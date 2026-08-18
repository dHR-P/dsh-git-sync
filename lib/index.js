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
import { readFile, writeFile, mkdir, copyFile, cp, rm, readdir, stat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve, sep, basename } from 'node:path';
import { zstdCompressSync, zstdDecompressSync, constants as zstdConstants } from 'node:zlib';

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
		bind: {
			account: str(bindSrc.account),
			centralRepo: str(bindSrc.centralRepo),
			centralBranch: str(bindSrc.centralBranch) || 'main'
		},
		workspaces: {}
	};
	for (const [p, v] of Object.entries(wsSrc)) {
		if (typeof v !== 'object' || v === null) continue;
		out.workspaces[p] = {
			enabled: v.enabled !== false,
			mode: v.mode === 'all' ? 'all' : 'conversations',
			name: str(v.name),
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
	const lines = ['# dsh-git-sync configuration (auto-managed; hand edits are preserved)', 'bind:', `  account: ${yamlScalar(c.bind.account ?? '')}`, `  centralRepo: ${yamlScalar(c.bind.centralRepo)}`, `  centralBranch: ${yamlScalar(c.bind.centralBranch)}`, 'workspaces:'];
	for (const [p, v] of Object.entries(c.workspaces)) {
		lines.push(`  ${yamlScalar(p)}:`);
		lines.push(`    enabled: ${v.enabled !== false}`);
		lines.push(`    mode: ${v.mode === 'all' ? 'all' : 'conversations'}`);
		lines.push(`    name: ${yamlScalar(v.name)}`);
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
	return { enabled: true, mode: 'conversations', name: '', remote: '', branch: 'main' };
}

// ---------------------------------------------------------------------------
// GitHub account: token lives in ~/.dsh/.credentials.yaml (never sent to the
// browser). The token is used ONLY for the GitHub API (identity, repo
// discovery, repo creation); git transport runs over SSH with the user's own
// keys, so the token never touches git.
// ---------------------------------------------------------------------------

const GITHUB_API = 'https://api.github.com';

async function readGithubToken() {
	try {
		const text = await readFile(join(DSH_HOME, '.credentials.yaml'), 'utf8');
		for (const line of text.split('\n')) {
			const m = line.match(/^(GITHUB_TOKEN|GH_TOKEN):\s*(.+?)\s*$/);
			if (m) return m[2].trim().replace(/^['"]|['"]$/g, '');
		}
		return '';
	} catch {
		return '';
	}
}

/** Update or insert the GITHUB_TOKEN line, preserving every other credential. */
async function writeGithubToken(token) {
	const path = join(DSH_HOME, '.credentials.yaml');
	let text = '';
	try {
		text = await readFile(path, 'utf8');
	} catch {
		text = '';
	}
	const lines = text.split('\n');
	let replaced = false;
	const out = lines.map((line) => {
		const m = line.match(/^(GITHUB_TOKEN|GH_TOKEN):\s*.*$/);
		if (m) {
			replaced = true;
			return `GITHUB_TOKEN: ${token}`;
		}
		return line;
	});
	if (!replaced) {
		if (out.length > 0 && out[out.length - 1] !== '') out.push('');
		out.push(`GITHUB_TOKEN: ${token}`);
	}
	await writeFile(path, out.join('\n').replace(/\n+$/, '\n'), 'utf8');
}

/** One GitHub API attempt. */
async function ghOnce(path, token, method, body) {
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: 'application/vnd.github+json',
		'X-GitHub-Api-Version': '2022-11-28'
	};
	if (body !== undefined) headers['content-type'] = 'application/json';
	try {
		const res = await fetch(GITHUB_API + path, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(20000)
		});
		if (res.status === 401 || res.status === 403) {
			return { ok: false, status: res.status, error: { code: 'github-auth', message: 'GitHub token 无效或权限不足（需要 repo scope）' } };
		}
		if (!res.ok) {
			return { ok: false, status: res.status, error: { code: 'github-http', message: `GitHub API HTTP ${res.status}` } };
		}
		return { ok: true, value: await res.json() };
	} catch (error) {
		return { ok: false, error: { code: 'github-network', message: String(error?.message ?? error) } };
	}
}

/**
 * GitHub API call with retry for transient network failures. Non-GET calls
 * must pass `retries: 0` (a retried create would duplicate the resource).
 */
async function ghJson(path, token, options = {}) {
	const { method = 'GET', body, retries = 2 } = options;
	for (let attempt = 0; ; attempt++) {
		const result = await ghOnce(path, token, method, body);
		if (result.ok || result.status === 401 || result.status === 403 || attempt >= retries) return result;
		await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
	}
}

/**
 * Repos owned by the account that are DSH sync repos: name starts with `dsh-`
 * AND carries the `dsh-sync` topic (auto-applied at creation). Other repos in
 * the account — even other `dsh-*` repos like plugin/preset sources — are
 * never mixed in. `sync:false` entries are listed for transparency only.
 */
async function githubSyncRepos(token) {
	const list = await ghJson('/user/repos?per_page=100&affiliation=owner&visibility=all', token);
	if (!list.ok) return list;
	const candidates = list.value.filter((r) => typeof r?.name === 'string' && r.name.startsWith('dsh-'));
	const out = [];
	for (const r of candidates) {
		let topics = [];
		const t = await ghJson(`/repos/${r.owner.login}/${r.name}/topics`, token);
		if (t.ok && Array.isArray(t.value?.names)) topics = t.value.names;
		out.push({
			name: r.name,
			sshUrl: r.ssh_url ?? `git@github.com:${r.owner.login}/${r.name}.git`,
			description: r.description ?? '',
			topics,
			sync: topics.includes('dsh-sync')
		});
	}
	return { ok: true, value: out };
}

/** Create a private DSH sync repo and tag it with the dsh-sync topic. */
async function githubCreateRepo(token, name) {
	if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(name) || name.length > 100) {
		return { ok: false, error: { code: 'invalid-name', message: '仓库名只允许字母/数字/._-，长度 ≤ 100' } };
	}
	const create = await ghJson('/user/repos', token, {
		method: 'POST',
		retries: 0,
		body: { name, private: true, description: 'dsh-git-sync managed repository', auto_init: false }
	});
	if (!create.ok) return create;
	const owner = create.value.owner?.login ?? '';
	const topic = await ghJson(`/repos/${owner}/${name}/topics`, token, { method: 'PUT', retries: 0, body: { names: ['dsh-sync'] } });
	void topic;
	return {
		ok: true,
		value: {
			name,
			sshUrl: create.value.ssh_url ?? `git@github.com:${owner}/${name}.git`,
			description: create.value.description ?? ''
		}
	};
}

// ---------------------------------------------------------------------------
// Central repo (dsh-dotfiles): mirrors account-level DSH configuration into
// ~/.dsh/dotfiles — presets.yml, plugins.yml, and a copy of settings.yaml.
// ---------------------------------------------------------------------------

const DOTFILES_DIR = join(DSH_HOME, 'dotfiles');

async function listAgentPresets() {
	const dir = join(DSH_HOME, '.agent-presets');
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
}

async function profileBundles() {
	try {
		const manifest = JSON.parse(await readFile(join(DSH_HOME, 'profiles', 'web', 'package.json'), 'utf8'));
		return manifest.dsh?.profile?.bundles ?? [];
	} catch {
		return [];
	}
}

/** Extract a `github:owner/repo` source from a package.json `repository` value. */
function repoToSource(repo) {
	const url = typeof repo === 'string' ? repo : repo && typeof repo.url === 'string' ? repo.url : '';
	let m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
	if (m) return `github:${m[1]}`;
	m = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec((url ?? '').trim());
	return m ? `github:${m[1]}` : '';
}

/**
 * Third-party plugin manifests: every profile bundle that is not an official
 * @deepseek-ai package, with a `github:...` source read from its own
 * package.json `repository` when available.
 */
async function pluginSources() {
	const bundles = await profileBundles();
	const out = [];
	for (const name of bundles) {
		if (name.startsWith('@deepseek-ai/')) continue;
		let source = '';
		try {
			const pkg = JSON.parse(await readFile(join(DSH_HOME, 'profiles', 'web', 'node_modules', name, 'package.json'), 'utf8'));
			source = repoToSource(pkg.repository);
		} catch {
			/* no manifest — source stays empty */
		}
		out.push({ name, source });
	}
	return out;
}

/** Parse the simple plugins.yml list (`- name: ...\n  source: ...`). */
async function readPluginsYml() {
	const out = [];
	try {
		let cur = null;
		for (const line of (await readFile(join(DOTFILES_DIR, 'plugins.yml'), 'utf8')).split('\n')) {
			const nameMatch = line.match(/^- name:\s*(.+?)\s*$/);
			if (nameMatch) {
				cur = { name: nameMatch[1].replace(/^['"]|['"]$/g, ''), source: '' };
				out.push(cur);
				continue;
			}
			const sourceMatch = line.match(/^\s+source:\s*(.+?)\s*$/);
			if (sourceMatch && cur) cur.source = sourceMatch[1].replace(/^['"]|['"]$/g, '');
		}
	} catch {
		/* none */
	}
	return out;
}

/** Files/dirs never mirrored into the central repo (dependencies, VCS internals, backups, build outputs, git remotes). */
const PLUGIN_SKIP = new Set(['node_modules', '.git', '.DS_Store', 'dist', 'tmp', 'coverage']);
/** Mirror exclude predicate: skip skip-listed basenames and `.bak.*` backup files. */
function pluginMirrorInclude(src) {
	const base = basename(src);
	if (PLUGIN_SKIP.has(base)) return false;
	return !/\.bak\./i.test(base);
}
/** Every non-official bundle with its real on-disk source directory (junction/`link:` resolves to the actual dir). */
async function pluginSourceDirs() {
	const bundles = await profileBundles();
	const out = [];
	for (const name of bundles) {
		if (name.startsWith('@deepseek-ai/')) continue;
		const pkgDir = join(DSH_HOME, 'profiles', 'web', 'node_modules', name);
		try {
			const stat = await realpath(pkgDir);
			// Only mirror real package directories (has package.json); skip anything odd.
			if (!existsSync(join(stat, 'package.json'))) continue;
			out.push({ name, dir: stat });
		} catch {
			/* not installed — skip */
		}
	}
	return out;
}

/**
 * Mirror every third-party plugin's source code into the central repo under
 * plugins/<name>/, so other devices pull the exact compatibility-fixed code
 * instead of re-downloading and re-debugging. Excludes dependencies/VCS/backups.
 */
async function syncPluginsToRepo() {
	const root = join(DOTFILES_DIR, 'plugins');
	const plugins = await pluginSourceDirs();
	// Refresh the whole mirror each push: drop the old tree, then copy the live
	// sources so a removed plugin never lingers in the snapshot.
	await rm(root, { recursive: true, force: true });
	await mkdir(root, { recursive: true });
	for (const { name, dir } of plugins) {
		const target = join(root, name);
		await mkdir(dirname(target), { recursive: true });
		await cp(dir, target, { recursive: true, force: true, filter: (src, _dest) => pluginMirrorInclude(src) });
	}
	return plugins.length;
}

/** Recursively collect the relative paths of every package dir (has package.json) under a base. */
async function collectPackageDirs(dir, rel = '', out = []) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
		const childDir = join(dir, entry.name);
		if (existsSync(join(childDir, 'package.json'))) out.push(childRel);
		else await collectPackageDirs(childDir, childRel, out);
	}
	return out;
}

/** Restore mirrored plugin code into this device's profile node_modules (plain dir, not a link). */
async function restorePluginsFromRepo() {
	const root = join(DOTFILES_DIR, 'plugins');
	const restored = [];
	const rels = await collectPackageDirs(root);
	const bundles = new Set(await profileBundles());
	for (const rel of rels) {
		// Only restore plugin names that the profile actually declares as bundles.
		if (!bundles.has(rel)) continue;
		const src = join(root, rel);
		const dir = join(DSH_HOME, 'profiles', 'web', 'node_modules', rel);
		await rm(dir, { recursive: true, force: true });
		await mkdir(dirname(dir), { recursive: true });
		await cp(src, dir, { recursive: true, force: true });
		restored.push(rel);
	}
	return restored;
}


/** Clone the central repo into ~/.dsh/dotfiles, or init a fresh repo there. */
async function ensureCentralRepo(runner, remote, branch) {
	if (existsSync(join(DOTFILES_DIR, '.git'))) return true;
	const clone = await runGitTransferRobust({ cwd: DSH_HOME, args: ['clone', '--progress', remote, DOTFILES_DIR], idleTimeoutMs: 60000 });
	if (clone.exitCode === 0) return true;
	// Fresh repo (nothing on the remote yet) or clone failure: init locally.
	// `git init -b <branch> <path>` creates the target directory itself, so the
	// spawn cwd must be an existing directory (DSH_HOME), never the target.
	await runner.run(['init', '-b', branch, DOTFILES_DIR], DSH_HOME);
	await runner.run(['remote', 'add', 'origin', remote], DOTFILES_DIR);
	return true;
}

function timestamp() {
	const d = new Date();
	const p = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function centralPush(runner, remote, branch) {
	await ensureCentralRepo(runner, remote, branch);
	const presets = await listAgentPresets();
	const plugins = await pluginSources();
	await writeFile(join(DOTFILES_DIR, 'presets.yml'), presets.map((p) => `- ${p}`).join('\n') + (presets.length > 0 ? '\n' : ''), 'utf8');
	const pluginsYml = plugins.map((p) => `- name: ${p.name}\n  source: ${p.source !== '' ? p.source : "''"}`).join('\n') + (plugins.length > 0 ? '\n' : '');
	await writeFile(join(DOTFILES_DIR, 'plugins.yml'), pluginsYml, 'utf8');
	try {
		await copyFile(join(DSH_HOME, 'settings.yaml'), join(DOTFILES_DIR, 'settings.yaml'));
	} catch {
		/* no local settings.yaml — leave whatever the repo has */
	}
	// Mirror every third-party plugin's actual source code so other devices pull
	// the exact compatibility-fixed build instead of re-downloading.
	const mirrored = await syncPluginsToRepo();
	const add = await runner.run(['add', '-A'], DOTFILES_DIR);
	if (add.exitCode !== 0) return { ok: false, error: { code: 'git-add', message: add.stderr.trim().split('\n')[0] || 'git add failed' } };
	const commit = await runner.run(['commit', '-m', 'dsh-git-sync: sync account config'], DOTFILES_DIR);
	const nothing = /nothing to commit|no changes added/i.test(commit.stderr) || /nothing to commit|no changes added/i.test(commit.stdout);
	if (commit.exitCode !== 0 && !nothing) return { ok: false, error: { code: 'git-commit', message: commit.stderr.trim().split('\n')[0] || 'git commit failed' } };
	const push = await runGitTransferRobust({ cwd: DOTFILES_DIR, args: ['push', '--progress', remote, branch], idleTimeoutMs: 60000 });
	if (push.exitCode !== 0) return { ok: false, error: { code: 'push-failed', message: push.stderr.trim().split('\n')[0] || 'git push failed' } };
	return { ok: true, value: { committed: !nothing, presets: presets.length, plugins: plugins.length, mirrored } };
}

async function centralPull(runner, remote, branch) {
	await ensureCentralRepo(runner, remote, branch);
	const pull = await runGitTransferRobust({ cwd: DOTFILES_DIR, args: ['pull', '--progress', '--ff-only', remote, branch], idleTimeoutMs: 60000 });
	if (pull.exitCode !== 0) {
		const line = pull.stderr.trim().split('\n')[0] || pull.stdout.trim().split('\n')[0] || 'git pull failed';
		return { ok: false, error: { code: 'pull-failed', message: line, hint: /ff-only|diverged|conflict/i.test(pull.stderr) ? '本地中央仓库有未推送的提交，请先推送' : undefined } };
	}
	let appliedSettings = false;
	let backup = '';
	const src = join(DOTFILES_DIR, 'settings.yaml');
	if (existsSync(src)) {
		const dst = join(DSH_HOME, 'settings.yaml');
		if (existsSync(dst)) {
			backup = `settings.yaml.bak.${timestamp()}`;
			await copyFile(dst, join(DSH_HOME, backup));
		}
		await copyFile(src, dst);
		appliedSettings = true;
	}
	let presets = [];
	try {
		presets = (await readFile(join(DOTFILES_DIR, 'presets.yml'), 'utf8')).split('\n').map((l) => l.replace(/^- /, '').trim()).filter(Boolean);
	} catch { /* none */ }
	const plugins = await readPluginsYml();
	const installed = new Set(await profileBundles());
	const missing = plugins.filter((p) => !installed.has(p.name));
	// Restore mirrored third-party plugin code into this device's node_modules so
	// it runs the exact compatibility-fixed build from the central repo.
	const restored = await restorePluginsFromRepo();
	return { ok: true, value: { pulled: true, appliedSettings, backup, presets, plugins, missing, restored } };
}

async function centralStatus(runner, remote, branch) {
	if (!existsSync(DOTFILES_DIR)) return { ok: true, value: { bound: false } };
	if (!existsSync(join(DOTFILES_DIR, '.git'))) {
		return { ok: true, value: { bound: true, local: null, remote: null, files: { settings: false, presets: false, plugins: false } } };
	}
	const local = await localGitInfo(runner, DOTFILES_DIR);
	const remoteInfo = remote !== '' ? await remoteAheadBehind(runner, DOTFILES_DIR, remote, branch) : null;
	return {
		ok: true,
		value: {
			bound: true,
			local,
			remote: remoteInfo,
			files: {
				settings: existsSync(join(DOTFILES_DIR, 'settings.yaml')),
				presets: existsSync(join(DOTFILES_DIR, 'presets.yml')),
				plugins: existsSync(join(DOTFILES_DIR, 'plugins.yml'))
			}
		}
	};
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
				// Non-interactive SSH with a connect timeout: transient network
				// failures fail fast instead of hanging on a prompt.
				argv: ['git', '-c', 'core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=10', ...argv],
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

/**
 * Run a git transport command with automatic fallback to GitHub's SSH-over-
 * 443 endpoint (official and reachable even where the default transport is
 * unstable) when the first attempt fails. Stored URLs stay standard
 * `git@github.com:...` — the fallback only rewrites argv for that one run.
 */
async function runGitRobust(runner, argv, cwd, timeoutMs) {
	const first = await runner.run(argv, cwd, timeoutMs);
	if (first.exitCode === 0) return first;
	const alt = argv.map((a) => (typeof a === 'string' && a.startsWith('git@github.com:') ? 'ssh://git@ssh.github.com:443/' + a.slice('git@github.com:'.length) : a));
	if (alt.every((a, i) => a === argv[i])) return first;
	return runner.run(alt, cwd, timeoutMs);
}

/**
 * Run a git transport command over a raw spawn with an ADAPTIVE idle timeout:
 * any stdout/stderr activity (git --progress emits transfer progress) resets
 * the idle timer, so a large or slow transfer is never killed while it is
 * still making progress. Only a sustained quiet period (default 60s) counts
 * as a hang. Total wall time is still capped (default 30 min).
 */
function runGitTransfer({ cwd, args, idleTimeoutMs = 60000, maxTotalMs = 30 * 60 * 1000 }) {
	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let lastActivity = Date.now();
		let timer = null;
		let settled = false;
		const startedAt = Date.now();
		const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		const arm = () => {
			clearTimeout(timer);
			const elapsed = Date.now() - startedAt;
			const remaining = Math.max(1000, Math.min(maxTotalMs - elapsed, idleTimeoutMs));
			timer = setTimeout(onIdle, remaining);
		};
		const onIdle = () => {
			if (settled) return;
			const idle = Date.now() - lastActivity;
			if (idle < idleTimeoutMs) {
				arm();
				return;
			}
			settled = true;
			child.kill();
			resolve({ exitCode: null, stdout, stderr, timedOut: true });
		};
		const onData = () => {
			lastActivity = Date.now();
			arm();
		};
		child.stdout.on('data', (d) => {
			stdout += d.toString('utf8');
			onData();
		});
		child.stderr.on('data', (d) => {
			stderr += d.toString('utf8');
			onData();
		});
		child.once('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ exitCode: null, stdout, stderr, timedOut: false, error: String(error) });
		});
		child.once('exit', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ exitCode: code, stdout, stderr, timedOut: false });
		});
		arm();
	});
}

/** Adaptive-timeout transport with the same SSH-over-443 fallback as runGitRobust. */
async function runGitTransferRobust({ cwd, args, idleTimeoutMs }) {
	const first = await runGitTransfer({ cwd, args, idleTimeoutMs });
	if (!first.timedOut && first.exitCode === 0) return first;
	const alt = args.map((a) => (typeof a === 'string' && a.startsWith('git@github.com:') ? 'ssh://git@ssh.github.com:443/' + a.slice('git@github.com:'.length) : a));
	if (alt.every((a, i) => a === args[i])) return first;
	return runGitTransfer({ cwd, args: alt, idleTimeoutMs });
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
	const fetch = await runGitTransferRobust({ cwd, args: ['fetch', '--progress', remote, branch], idleTimeoutMs: 60000 });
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

// ---------------------------------------------------------------------------
// Cross-device logical workspace name: the `.dsh-sync/<name>/` mirror
// directory must be identical across devices, so it is keyed by the config
// `name` (or, when empty, derived from the remote repo basename) — NEVER by
// the local absolute path. Local sessions still live under
// ~/.dsh/sessions/<projectKey(localCwd)>, and pull rewrites each restored
// session's header `cwd` to the local path so the workspace registry
// re-attaches it to the local workspace.
// ---------------------------------------------------------------------------

function syncDirName(conf) {
	const name = (conf && conf.name ? conf.name : '').trim();
	if (name !== '') return name;
	const remote = conf && conf.remote ? conf.remote : '';
	const m = /[:/]([^/:]+?)(?:\.git)?\/?$/.exec(remote);
	const base = m ? m[1] : '';
	return (base || 'workspace').replace(/[^A-Za-z0-9_.-]/g, '-');
}

/**
 * Rewrite a session log's header `cwd` to a local path, preserving every
 * event frame byte-for-byte. The JSONL artifact is a concatenation of
 * independent zstd frames; the FIRST frame carries exactly the header line.
 * We scan for the first complete frame boundary, decompress only that frame,
 * swap `cwd`, recompress it with the same checksum flag, and splice the rest
 * of the file through untouched.
 * @returns the rewritten bytes (or the original when the cwd already matches).
 */
function rewriteSessionHeaderCwd(bytes, newCwd) {
	const frames = scanZstdFrames(bytes);
	if (frames.length === 0) throw new Error('session log has no zstd frame');
	const first = frames[0];
	const headerPlain = zstdDecompressSync(bytes.subarray(first.start, first.end)).toString('utf8');
	if (headerPlain.trim() === '' || headerPlain[headerPlain.length - 1] !== '\n') throw new Error('corrupt session log: first frame is not one header line');
	let header;
	try {
		header = JSON.parse(headerPlain.trim());
	} catch {
		throw new Error('corrupt session log: header is not valid JSON');
	}
	if (typeof header !== 'object' || header === null || header.type !== 'session') throw new Error('corrupt session log: header is not a session header');
	if (header.cwd === newCwd) return bytes;
	header.cwd = newCwd;
	const newHeader = Buffer.from(JSON.stringify(header) + '\n', 'utf8');
	const newFrame = zstdCompressSync(newHeader, { params: { [zstdConstants.ZSTD_c_checksumFlag]: 1 } });
	return Buffer.concat([newFrame, bytes.subarray(first.end)]);
}

/** Locate complete zstd frame boundaries without decompressing (DSH format: concatenated frames). */
function scanZstdFrames(buffer) {
	const ZSTD_MAGIC = 4247762216;
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) break;
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('corrupt session log: invalid frame magic');
		offset += 4;
		if (offset === buffer.length) break;
		const descriptor = buffer.readUInt8(offset);
		offset += 1;
		if ((descriptor & 24) !== 0) throw new Error('corrupt session log: reserved frame-header bit');
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < remainingHeaderBytes) break;
		offset += remainingHeaderBytes;
		for (;;) {
			if (buffer.length - offset < 3) break;
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = blockHeader >>> 1 & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) throw new Error('corrupt session log: reserved block type');
			const payloadBytes = blockType === 1 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) break;
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (checksum) {
			if (buffer.length - offset < 4) break;
			offset += 4;
		}
		frames.push({ start, end: offset });
	}
	return frames;
}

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

/** Push one session's log into the workspace's .dsh-sync mirror under the logical name (overwrite = latest wins). */
async function copySessionForPush(workspacePath, cwd, syncName, id) {
	const src = sessionSourceFile(cwd, id);
	if (!existsSync(src)) return false;
	const dst = join(workspacePath, '.dsh-sync', syncName, id, 'session.jsonl.zstd');
	await mkdir(dirname(dst), { recursive: true });
	await copyFile(src, dst);
	return true;
}

/**
 * Restore sessions present in .dsh-sync/<syncName> but missing locally. Each
 * restored log's header `cwd` is REWRITTEN to the local workspace path (the
 * mirror stores sessions keyed by the logical name, path-independent across
 * devices; DSH validates that a session's file path matches its header cwd,
 * so the local copy must carry the local path). Never overwrite live files.
 */
async function copySessionsForPull(workspacePath, cwd, syncName) {
	const syncDir = join(workspacePath, '.dsh-sync', syncName);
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
		const bytes = rewriteSessionHeaderCwd(await readFile(srcFile), cwd);
		await writeFile(dstFile, bytes);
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
						if (typeof payload.patch.name === 'string') cur.name = payload.patch.name.trim();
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
					// `remote` stays the configured URL string (spread from conf);
					// `remoteStatus` carries the fetch compare result object.
					items.push({ path: workspace.path, title: workspace.title, ...conf, ...local, remoteStatus: remote });
				}
				json(res, OK(items));
				return;
			}

			// -------- GitHub account (token lives host-side; no gate) --------
			if (pathname === '/dsh-git-sync/github/token') {
				const token = typeof payload === 'object' && payload !== null ? payload.token : void 0;
				if (typeof token !== 'string' || token.trim() === '') {
					json(res, FAIL(BAD_REQUEST));
					return;
				}
				const clean = token.trim();
				const me = await ghJson('/user', clean);
				if (!me.ok) {
					json(res, FAIL(me.error));
					return;
				}
				await writeGithubToken(clean);
				const cfg = await readConfig();
				cfg.bind.account = me.value.login ?? '';
				await writeConfig(cfg);
				json(res, OK({ login: me.value.login ?? '', name: me.value.name ?? '' }));
				return;
			}
			if (pathname === '/dsh-git-sync/github/me') {
				const token = await readGithubToken();
				if (token === '') {
					json(res, OK({ login: null }));
					return;
				}
				const me = await ghJson('/user', token);
				if (!me.ok) {
					json(res, OK({ login: null, error: me.error }));
					return;
				}
				json(res, OK({ login: me.value.login ?? '', name: me.value.name ?? '' }));
				return;
			}
			if (pathname === '/dsh-git-sync/github/repos') {
				const token = await readGithubToken();
				if (token === '') {
					json(res, FAIL({ code: 'no-token', message: '未登录 GitHub' }));
					return;
				}
				const result = await githubSyncRepos(token);
				if (!result.ok) {
					json(res, FAIL(result.error));
					return;
				}
				json(res, OK(result.value));
				return;
			}
			if (pathname === '/dsh-git-sync/github/create') {
				const token = await readGithubToken();
				if (token === '') {
					json(res, FAIL({ code: 'no-token', message: '未登录 GitHub' }));
					return;
				}
				const name = typeof payload === 'object' && payload !== null ? payload.name : void 0;
				const result = await githubCreateRepo(token, name);
				if (!result.ok) {
					json(res, FAIL(result.error));
					return;
				}
				json(res, OK(result.value));
				return;
			}

			// -------- Central repo (dsh-dotfiles account config) --------
			if (pathname === '/dsh-git-sync/central/status' || pathname === '/dsh-git-sync/central/push' || pathname === '/dsh-git-sync/central/pull') {
				const cfg = await readConfig();
				const remote = cfg.bind.centralRepo ?? '';
				const branch = cfg.bind.centralBranch || 'main';
				if (remote === '') {
					json(res, FAIL({ code: 'not-configured', message: '中央仓库未绑定（先登录 GitHub 并选择/创建 dsh-dotfiles）' }));
					return;
				}
				if (pathname === '/dsh-git-sync/central/status') {
					json(res, OK(await centralStatus(runner, remote, branch)));
					return;
				}
				if (pathname === '/dsh-git-sync/central/push') {
					const result = await centralPush(runner, remote, branch);
					json(res, result.ok ? OK(result.value) : FAIL(result.error));
					return;
				}
				const result = await centralPull(runner, remote, branch);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}

			// -------- one-click plugin install (dsh plugin add) --------
			if (pathname === '/dsh-git-sync/plugin/install') {
				const source = typeof payload === 'object' && payload !== null ? payload.source : void 0;
				if (typeof source !== 'string' || !/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source)) {
					json(res, FAIL(BAD_REQUEST));
					return;
				}
				const outcome = await new Promise((resolvePromise) => {
					const child = spawn('npx.cmd', ['--no-install', '@deepseek-ai/dsh', 'plugin', '--profile', 'web', 'add', source], {
						cwd: DSH_HOME,
						stdio: 'ignore',
						windowsHide: true
					});
					const timer = setTimeout(() => {
						child.kill();
						resolvePromise({ ok: false, error: { code: 'timeout', message: '安装超时（网络慢？请重试或手动安装）' } });
					}, 180000);
					child.once('error', (error) => {
						clearTimeout(timer);
						resolvePromise({ ok: false, error: { code: 'spawn', message: `无法启动 npx：${String(error)}` } });
					});
					child.once('exit', (code) => {
						clearTimeout(timer);
						if (code === 0) resolvePromise({ ok: true, value: { source } });
						else resolvePromise({ ok: false, error: { code: 'install-failed', message: `dsh plugin add 退出码 ${code}（请手动安装：dsh plugin --profile web add ${source}）` } });
					});
				});
				json(res, outcome.ok ? OK(outcome.value) : FAIL(outcome.error));
				return;
			}

			// -------- new-device workspace clone: clone a sync repo to a local
			// path, register it as a workspace, and pull sessions (rewriting
			// each restored header cwd to the local path). No gate: the target
			// directory does not exist as a workspace yet — this is what creates it.
			if (pathname === '/dsh-git-sync/workspace/clone') {
				const remote = typeof payload === 'object' && payload !== null ? payload.remote : void 0;
				const localPath = typeof payload === 'object' && payload !== null ? payload.path : void 0;
				const branch = typeof payload === 'object' && payload !== null && typeof payload.branch === 'string' && payload.branch.trim() !== '' ? payload.branch.trim() : 'main';
				const name = typeof payload === 'object' && payload !== null && typeof payload.name === 'string' ? payload.name.trim() : '';
				if (typeof remote !== 'string' || remote.trim() === '' || typeof localPath !== 'string' || localPath.trim() === '') {
					json(res, FAIL(BAD_REQUEST));
					return;
				}
				// Refuse to clone over an existing non-empty directory.
				if (existsSync(localPath)) {
					const existing = await readdir(localPath);
					if (existing.length > 0) {
						json(res, FAIL({ code: 'target-not-empty', message: '目标目录已存在且非空，请选择空目录或新路径' }));
						return;
					}
				}
				await mkdir(localPath, { recursive: true });
				const clone = await runGitTransferRobust({ cwd: localPath, args: ['clone', '--progress', remote, '.'], idleTimeoutMs: 60000 });
				if (clone.exitCode !== 0) {
					json(res, FAIL({ code: 'clone-failed', message: clone.stderr.trim().split('\n')[0] || clone.stdout.trim().split('\n')[0] || 'git clone failed' }));
					return;
				}
				let workspace;
				try {
					workspace = await ctx.workspaceRegistry.create(localPath, name !== '' ? name : basename(localPath));
				} catch (error) {
					json(res, FAIL({ code: 'workspace-create', message: `目录已克隆，但注册工作区失败：${String(error?.message ?? error)}` }));
					return;
				}
				// Bind the workspace in config so future pushes/pulls work.
				const cfg = await readConfig();
				const cur = cfg.workspaces[localPath] || defaultWorkspaceConf();
				cur.enabled = true;
				cur.mode = 'conversations';
				if (name !== '') cur.name = name;
				cur.remote = remote.trim();
				cur.branch = branch;
				cfg.workspaces[localPath] = cur;
				await writeConfig(cfg);
				// Pull sessions from the freshly cloned .dsh-sync mirror.
				const syncName = syncDirName(cur);
				const restored = await copySessionsForPull(localPath, localPath, syncName);
				json(res, OK({
					path: localPath,
					workspaceId: workspace.workspaceId,
					title: workspace.title,
					restored,
					requiresRestart: restored.length > 0
				}));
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
				json(res, OK({ ...local, sessions, remote: conf.remote, remoteStatus: remote, mode: conf.mode, remoteConfigured: conf.remote !== '' }));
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
				const syncName = syncDirName(conf);
				let sessionsCopied = 0;
				if (conf.mode !== 'all') {
					const ids = await sessionIdsForCwd(ctx, allowed.canonical);
					for (const id of ids) {
						if (await copySessionForPush(allowed.canonical, allowed.canonical, syncName, id)) sessionsCopied++;
					}
				}
				const add = await runner.run(conf.mode === 'all' ? ['add', '-A'] : ['add', '.dsh-sync'], allowed.canonical);
				if (add.exitCode !== 0) {
					json(res, FAIL({ code: 'git-add', message: add.stderr.trim().split('\n')[0] || 'git add failed' }));
					return;
				}
				const message = payload && typeof payload.message === 'string' && payload.message.trim() !== '' ? payload.message.trim() : conf.mode === 'all' ? 'dsh-git-sync: full workspace sync' : `dsh-git-sync: sync ${sessionsCopied} session(s)`;
				const commit = await runner.run(['commit', '-m', message], allowed.canonical);
				const nothingToCommit = /nothing to commit|no changes added/i.test(commit.stderr) || /nothing to commit|no changes added/i.test(commit.stdout);
				if (commit.exitCode !== 0 && !nothingToCommit) {
					json(res, FAIL({ code: 'git-commit', message: commit.stderr.trim().split('\n')[0] || 'git commit failed' }));
					return;
				}
				const push = await runGitTransferRobust({ cwd: allowed.canonical, args: ['push', '--progress', conf.remote, conf.branch || 'main'], idleTimeoutMs: 60000 });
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
				const pullArgs = conf.mode === 'all' ? ['pull', '--progress', conf.remote, conf.branch || 'main'] : ['pull', '--progress', '--ff-only', conf.remote, conf.branch || 'main'];
				const pull = await runGitTransferRobust({ cwd: allowed.canonical, args: pullArgs, idleTimeoutMs: 60000 });
				if (pull.exitCode !== 0) {
					const line = pull.stderr.trim().split('\n')[0] || pull.stdout.trim().split('\n')[0] || 'git pull failed';
					json(res, FAIL({ code: 'pull-failed', message: line, hint: /ff-only|diverged|conflict/i.test(pull.stderr) ? '本地有未推送的提交（可能含未上传的会话），请先推送' : undefined }));
					return;
				}
				let sessionsRestored = [];
				if (conf.mode !== 'all') {
					sessionsRestored = await copySessionsForPull(allowed.canonical, allowed.canonical, syncDirName(conf));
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
