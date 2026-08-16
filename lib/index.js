/**
 * dsh-git-sync — host half.
 *
 * Git-based multi-device sync for DSH workspaces:
 *   POST /dsh-git-sync/config      { } | { workspacePath, patch } | { bind, patch } -> config
 *   POST /dsh-git-sync/workspaces  { } -> [{ path, title, mode, remote, branch, enabled, gitRoot, branch, changed, remote }]
 *   POST /dsh-git-sync/status      { path } -> local + session list + remote ahead/behind
 *   POST /dsh-git-sync/push        { path, message? } -> upload (conversations -> .dsh-sync/, all -> git add -A)
 *   POST /dsh-git-sync/pull        { path } -> fetch/merge + restore missing sessions into ~/.dsh/sessions
 *
 * Config lives in ~/.dsh/.git-sync.yaml (host-only, no secrets; git credentials
 * come from the system git credential store). Every requested path must resolve
 * inside a registered workspace root (same security boundary as dsh-layout-tools).
 */
import { readFile, writeFile, mkdir, copyFile, readdir, stat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const DSH_HOME = resolve(
	process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
);
const CONFIG_PATH = join(DSH_HOME, '.git-sync.yaml');
const SESSIONS_ROOT = join(DSH_HOME, 'sessions');
const OUTPUT_CAP_BYTES = 1 << 20;
const BODY_CAP_BYTES = 1 << 20;

// ---------------------------------------------------------------------------
// Config (schema-specific YAML subset; 2-space indent, quoted strings when
// the value contains anything outside [A-Za-z0-9._/-]).
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = { bind: { centralRepo: '', centralBranch: 'main' }, workspaces: {} };

function str(v) {
	return typeof v === 'string' ? v : '';
}

function parseScalar(s) {
	if (s === 'true') return true;
	if (s === 'false') return false;
	if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
		const quote = s[0];
		let inner = s.slice(1, -1);
		if (quote === '"') inner = inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
		else inner = inner.replace(/''/g, "'");
		return inner;
	}
	return s;
}

function normalizeConfig(c) {
	const src = c && typeof c === 'object' ? c : {};
	const bindSrc = src.bind && typeof src.bind === 'object' ? src.bind : {};
	const wsSrc = src.workspaces && typeof src.workspaces === 'object' ? src.workspaces : {};
	const out = {
		bind: { centralRepo: str(bindSrc.centralRepo), centralBranch: str(bindSrc.centralBranch) || 'main' },
		workspaces: {}
	};
	for (const [p, v] of Object.entries(wsSrc)) {
		if (typeof v !== 'object' || v === null) continue;
		out.workspaces[p] = {
			enabled: v.enabled !== false,
			mode: v.mode === 'all' ? 'all' : 'conversations',
			remote: str(v.remote),
			branch: str(v.branch) || 'main'
		};
	}
	return out;
}

/** Find the key/value colon that is NOT inside a quoted string. */
function findColon(content) {
	let quote = null;
	for (let i = 0; i < content.length; i++) {
		const ch = content[i];
		if (quote !== null) {
			if (ch === quote) {
				if (quote === "'" && content[i + 1] === "'") {
					i++;
					continue;
				}
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ':') return i;
	}
	return -1;
}

function parseConfig(text) {
	const root = {};
	const stack = [{ indent: -1, obj: root }];
	for (const raw of text.split('\n')) {
		const line = raw.replace(/#.*$/, '').trimEnd();
		if (line.trim() === '') continue;
		const indent = line.match(/^ */)[0].length;
		const content = line.trim();
		while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
		const parent = stack[stack.length - 1].obj;
		const colon = findColon(content);
		if (colon < 0) continue;
		const key = parseScalar(content.slice(0, colon).trim());
		const rest = content.slice(colon + 1).trim();
		if (rest === '') {
			const child = {};
			parent[key] = child;
			stack.push({ indent, obj: child });
		} else {
			parent[key] = parseScalar(rest);
		}
	}
	return normalizeConfig(root);
}

function yamlScalar(v) {
	if (typeof v === 'boolean') return v ? 'true' : 'false';
	const s = String(v);
	if (s === '') return "''";
	if (/^[A-Za-z0-9._/-]+$/.test(s)) return s;
	return "'" + s.replace(/'/g, "''") + "'";
}

function stringifyConfig(c) {
	const lines = ['# dsh-git-sync configuration (auto-managed; hand edits are preserved)', 'bind:', `  centralRepo: ${yamlScalar(c.bind.centralRepo)}`, `  centralBranch: ${yamlScalar(c.bind.centralBranch)}`, 'workspaces:'];
	for (const [p, v] of Object.entries(c.workspaces)) {
		lines.push(`  ${yamlScalar(p)}:`);
		lines.push(`    enabled: ${v.enabled !== false}`);
		lines.push(`    mode: ${v.mode === 'all' ? 'all' : 'conversations'}`);
		lines.push(`    remote: ${yamlScalar(v.remote)}`);
		lines.push(`    branch: ${yamlScalar(v.branch || 'main')}`);
	}
	return lines.join('\n') + '\n';
}

async function readConfig() {
	try {
		return parseConfig(await readFile(CONFIG_PATH, 'utf8'));
	} catch {
		return { ...DEFAULT_CONFIG, workspaces: {} };
	}
}

async function writeConfig(config) {
	await writeFile(CONFIG_PATH, stringifyConfig(config), 'utf8');
}

function defaultWorkspaceConf() {
	return { enabled: true, mode: 'conversations', remote: '', branch: 'main' };
}

// ---------------------------------------------------------------------------
// projectKey: DSH's session project-directory encoding (must match
// dsh-session-persistence-jsonl so session files land in the same folders).
// ---------------------------------------------------------------------------

function projectKey(cwd) {
	if (cwd.length === 0) throw new Error('cannot encode an empty project path');
	let readable = '';
	let separatorRun = false;
	for (let i = 0; i < cwd.length; i++) {
		const code = cwd.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch === '/' || ch === '\\' || ch === ':') {
			if (!separatorRun) readable += '-';
			separatorRun = true;
		} else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
			readable += ch;
			separatorRun = false;
		} else {
			readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
			separatorRun = false;
		}
	}
	return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

// ---------------------------------------------------------------------------
// Git runner (ctx.subprocess seam — same as dsh-layout-tools).
// ---------------------------------------------------------------------------

function subprocessRunner(ctx) {
	return {
		async run(argv, cwd, timeoutMs = 1e4) {
			const spec = {
				argv: ['git', ...argv],
				cwd,
				stdio: {
					stdin: 'ignore',
					stdout: { maxBytes: OUTPUT_CAP_BYTES },
					stderr: { maxBytes: OUTPUT_CAP_BYTES }
				},
				graceMs: timeoutMs
			};
			const handle = ctx.subprocess.spawn(spec);
			const outcome = await handle.done;
			const stdout = handle.collected.stdout?.readFrom(0).text ?? '';
			const stderr = handle.collected.stderr?.readFrom(0).text ?? '';
			return { exitCode: outcome.exitCode, stdout, stderr };
		}
	};
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

async function headBranch(runner, cwd) {
	const r = await runner.run(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
	if (r.exitCode === 0) return r.stdout.trim();
	const s = await runner.run(['symbolic-ref', '--short', 'HEAD'], cwd);
	if (s.exitCode === 0) return s.stdout.trim();
	return '';
}

async function ensureRepo(runner, cwd) {
	if (existsSync(join(cwd, '.git'))) return;
	await runner.run(['init'], cwd);
}

async function localGitInfo(runner, cwd) {
	const top = await runner.run(['rev-parse', '--show-toplevel'], cwd);
	if (top.exitCode !== 0) return { gitRoot: null, branch: null, changed: [] };
	const branch = await headBranch(runner, cwd);
	const status = await runner.run(['status', '--porcelain', '-z'], cwd);
	const changed = status.exitCode === 0 && status.stdout !== '' ? status.stdout.trim().split('\0').filter(Boolean).length : 0;
	return { gitRoot: top.stdout.trim(), branch, changed };
}

/** Fetch the remote branch and report ahead/behind vs FETCH_HEAD (network). */
async function remoteAheadBehind(runner, cwd, remote, branch) {
	const fetch = await runner.run(['fetch', '--quiet', remote, branch], cwd, 30000);
	if (fetch.exitCode !== 0) {
		return { ok: false, error: fetch.stderr.trim().split('\n')[0] || 'git fetch failed' };
	}
	let ahead = 0;
	let behind = 0;
	const a = await runner.run(['rev-list', '--count', 'FETCH_HEAD..HEAD'], cwd);
	if (a.exitCode === 0) ahead = Number(a.stdout.trim()) || 0;
	const b = await runner.run(['rev-list', '--count', 'HEAD..FETCH_HEAD'], cwd);
	if (b.exitCode === 0) behind = Number(b.stdout.trim()) || 0;
	return { ok: true, ahead, behind };
}

// ---------------------------------------------------------------------------
// Session file plumbing
// ---------------------------------------------------------------------------

async function sessionIdsForCwd(ctx, cwd) {
	try {
		if (typeof ctx.sessionPersistence?.list !== 'function') return [];
		const headers = await ctx.sessionPersistence.list();
		return headers.filter((h) => h && h.cwd === cwd).map((h) => h.id);
	} catch {
		return [];
	}
}

function sessionSourceFile(cwd, id) {
	return join(SESSIONS_ROOT, projectKey(cwd), id, 'session.jsonl.zstd');
}

/** Push one session's log into the workspace's .dsh-sync mirror (overwrite = latest wins). */
async function copySessionForPush(workspacePath, cwd, id) {
	const src = sessionSourceFile(cwd, id);
	if (!existsSync(src)) return false;
	const dst = join(workspacePath, '.dsh-sync', projectKey(cwd), id, 'session.jsonl.zstd');
	await mkdir(dirname(dst), { recursive: true });
	await copyFile(src, dst);
	return true;
}

/** Restore sessions present in .dsh-sync but missing locally (never overwrite live files). */
async function copySessionsForPull(workspacePath, cwd) {
	const syncDir = join(workspacePath, '.dsh-sync', projectKey(cwd));
	let entries;
	try {
		entries = await readdir(syncDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const restored = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const id = entry.name;
		const srcFile = join(syncDir, id, 'session.jsonl.zstd');
		const dstFile = sessionSourceFile(cwd, id);
		if (!existsSync(srcFile) || existsSync(dstFile)) continue;
		await mkdir(dirname(dstFile), { recursive: true });
		await copyFile(srcFile, dstFile);
		restored.push(id);
	}
	return restored;
}

/** Session list for a workspace: id + file size + mtime. */
async function listSessions(cwd) {
	const dir = join(SESSIONS_ROOT, projectKey(cwd));
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const sessions = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const file = join(dir, entry.name, 'session.jsonl.zstd');
		try {
			const info = await stat(file);
			sessions.push({ id: entry.name, size: info.size, updatedAt: info.mtimeMs });
		} catch {
			/* torn/absent log — skip */
		}
	}
	sessions.sort((a, b) => b.updatedAt - a.updatedAt);
	return sessions;
}

// ---------------------------------------------------------------------------
// HTTP plumbing (mirrors dsh-layout-tools)
// ---------------------------------------------------------------------------

const OK = (value) => ({ ok: true, value });
const FAIL = (error) => ({ ok: false, error });
const BAD_REQUEST = { code: 'internal', message: 'malformed request' };

async function readJsonBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > BODY_CAP_BYTES) {
			req.destroy();
			return null;
		}
		chunks.push(chunk);
	}
	const text = Buffer.concat(chunks).toString('utf8');
	if (text === '') return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function pathOf(payload) {
	if (typeof payload !== 'object' || payload === null) return null;
	const path = payload.path;
	return typeof path === 'string' && path !== '' ? path : null;
}

function json(res, envelope, status = 200) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(envelope));
}

function createWorkspaceGate(ctx) {
	return async (path) => {
		let canonical;
		try {
			canonical = await realpath(path);
		} catch {
			return { ok: false, error: { code: 'workspace-unknown', message: 'path does not resolve on disk' } };
		}
		const roots = ctx.workspaceRegistry.list().map((workspace) => workspace.path);
		if (roots.some((root) => canonical === root || canonical.startsWith(root + sep))) {
			return { ok: true, canonical };
		}
		return { ok: false, error: { code: 'workspace-unknown', message: 'path is not inside a registered workspace' } };
	};
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function registerRoutes(ctx) {
	const runner = subprocessRunner(ctx);
	const gate = createWorkspaceGate(ctx);
	const handler = async (req, res) => {
		if (req.method !== 'POST') {
			res.writeHead(405);
			res.end();
			return;
		}
		if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
			res.writeHead(415);
			res.end();
			return;
		}
		const pathname = new URL(req.url ?? '/', 'http://x').pathname;
		const payload = await readJsonBody(req);

		try {
			// -------- config: read / patch workspace / patch bind --------
			if (pathname === '/dsh-git-sync/config') {
				const cfg = await readConfig();
				if (payload && typeof payload.workspacePath === 'string') {
					const wp = payload.workspacePath;
					const allowed = await gate(wp);
					if (!allowed.ok) {
						json(res, FAIL(allowed.error));
						return;
					}
					const cur = cfg.workspaces[wp] || defaultWorkspaceConf();
					if (payload.patch && typeof payload.patch === 'object') {
						if (typeof payload.patch.enabled === 'boolean') cur.enabled = payload.patch.enabled;
						if (payload.patch.mode === 'all' || payload.patch.mode === 'conversations') cur.mode = payload.patch.mode;
						if (typeof payload.patch.remote === 'string') cur.remote = payload.patch.remote.trim();
						if (typeof payload.patch.branch === 'string' && payload.patch.branch.trim() !== '') cur.branch = payload.patch.branch.trim();
					}
					cfg.workspaces[wp] = cur;
					await writeConfig(cfg);
					json(res, OK(await readConfig()));
					return;
				}
				if (payload && payload.bind && typeof payload.bind === 'object') {
					if (typeof payload.bind.centralRepo === 'string') cfg.bind.centralRepo = payload.bind.centralRepo.trim();
					if (typeof payload.bind.centralBranch === 'string' && payload.bind.centralBranch.trim() !== '') cfg.bind.centralBranch = payload.bind.centralBranch.trim();
					await writeConfig(cfg);
					json(res, OK(await readConfig()));
					return;
				}
				json(res, OK(cfg));
				return;
			}

			// -------- workspaces: list + local status + remote compare --------
			if (pathname === '/dsh-git-sync/workspaces') {
				const cfg = await readConfig();
				const items = [];
				for (const workspace of ctx.workspaceRegistry.list()) {
					const conf = cfg.workspaces[workspace.path] || defaultWorkspaceConf();
					let local = { gitRoot: null, branch: null, changed: 0 };
					let remote = null;
					try {
						local = await localGitInfo(runner, workspace.path);
						if (conf.remote !== '' && conf.enabled) {
							remote = await remoteAheadBehind(runner, workspace.path, conf.remote, conf.branch);
						}
					} catch (error) {
						local = { gitRoot: null, branch: null, changed: 0, error: String(error?.message ?? error) };
					}
					items.push({ path: workspace.path, title: workspace.title, ...conf, ...local, remote });
				}
				json(res, OK(items));
				return;
			}

			// -------- per-workspace status (path-gated) --------
			const path = pathOf(payload);
			if (path === null) {
				json(res, FAIL(BAD_REQUEST));
				return;
			}
			const allowed = await gate(path);
			if (!allowed.ok) {
				json(res, FAIL(allowed.error));
				return;
			}

			if (pathname === '/dsh-git-sync/status') {
				const cfg = await readConfig();
				const conf = cfg.workspaces[allowed.canonical] || defaultWorkspaceConf();
				const local = await localGitInfo(runner, allowed.canonical);
				const sessions = await listSessions(allowed.canonical);
				const remote = conf.remote !== '' && conf.enabled ? await remoteAheadBehind(runner, allowed.canonical, conf.remote, conf.branch) : null;
				json(res, OK({ ...local, sessions, remote, mode: conf.mode, remoteConfigured: conf.remote !== '' }));
				return;
			}

			if (pathname === '/dsh-git-sync/push') {
				const cfg = await readConfig();
				const conf = cfg.workspaces[allowed.canonical] || defaultWorkspaceConf();
				if (conf.remote === '') {
					json(res, FAIL({ code: 'not-configured', message: '该工作区尚未配置远程仓库' }));
					return;
				}
				await ensureRepo(runner, allowed.canonical);
				let sessionsCopied = 0;
				if (conf.mode !== 'all') {
					const ids = await sessionIdsForCwd(ctx, allowed.canonical);
					for (const id of ids) {
						if (await copySessionForPush(allowed.canonical, allowed.canonical, id)) sessionsCopied++;
					}
				}
				const add = await runner.run(conf.mode === 'all' ? ['add', '-A'] : ['add', '.dsh-sync'], allowed.canonical);
				if (add.exitCode !== 0) {
					json(res, FAIL({ code: 'git-add', message: add.stderr.trim().split('\n')[0] || 'git add failed' }));
					return;
				}
				const message = payload && typeof payload.message === 'string' && payload.message.trim() !== '' ? payload.message.trim() : conf.mode === 'all' ? 'dsh-git-sync: full workspace sync' : `dsh-git-sync: sync ${sessionsCopied} session(s)`;
				const commit = await runner.run(['commit', '-m', message], allowed.canonical);
				const nothingToCommit = /nothing to commit|no changes added/i.test(commit.stderr);
				if (commit.exitCode !== 0 && !nothingToCommit) {
					json(res, FAIL({ code: 'git-commit', message: commit.stderr.trim().split('\n')[0] || 'git commit failed' }));
					return;
				}
				const push = await runner.run(['push', conf.remote, conf.branch || 'main'], allowed.canonical, 60000);
				if (push.exitCode !== 0) {
					json(res, FAIL({ code: 'push-failed', message: push.stderr.trim().split('\n')[0] || 'git push failed' }));
					return;
				}
				json(res, OK({ pushed: true, sessions: sessionsCopied, committed: !nothingToCommit, message }));
				return;
			}

			if (pathname === '/dsh-git-sync/pull') {
				const cfg = await readConfig();
				const conf = cfg.workspaces[allowed.canonical] || defaultWorkspaceConf();
				if (conf.remote === '') {
					json(res, FAIL({ code: 'not-configured', message: '该工作区尚未配置远程仓库' }));
					return;
				}
				await ensureRepo(runner, allowed.canonical);
				const pullArgs = conf.mode === 'all' ? ['pull', conf.remote, conf.branch || 'main'] : ['pull', '--ff-only', conf.remote, conf.branch || 'main'];
				const pull = await runner.run(pullArgs, allowed.canonical, 60000);
				if (pull.exitCode !== 0) {
					const line = pull.stderr.trim().split('\n')[0] || pull.stdout.trim().split('\n')[0] || 'git pull failed';
					json(res, FAIL({ code: 'pull-failed', message: line, hint: /ff-only|diverged|conflict/i.test(pull.stderr) ? '本地有未推送的提交（可能含未上传的会话），请先推送' : undefined }));
					return;
				}
				let sessionsRestored = [];
				if (conf.mode !== 'all') {
					sessionsRestored = await copySessionsForPull(allowed.canonical, allowed.canonical);
				}
				json(res, OK({ pulled: true, sessions: sessionsRestored.length, requiresRestart: sessionsRestored.length > 0 }));
				return;
			}

			res.writeHead(404);
			res.end();
		} catch (error) {
			ctx.logger.warn(`dsh-git-sync: ${pathname} failed: ${String(error)}`);
			json(res, FAIL({ code: 'internal', message: String(error) }), 500);
		}
	};
	const disposer = ctx.webServer.register({ kind: 'prefix', path: '/dsh-git-sync', handler });
	return () => disposer();
}

const inject = ['webServer', 'subprocess', 'workspaceRegistry', 'sessionPersistence'];

function apply(ctx) {
	ctx.effect(() => registerRoutes(ctx), 'dsh-git-sync: /dsh-git-sync routes');
}

export { apply, inject };
