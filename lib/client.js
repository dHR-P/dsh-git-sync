/**
 * dsh-git-sync — client half (hand-written __ModuleLoader__ bundle).
 *
 * Settings card in Settings → plugin configuration (settings.plugin.item):
 *  - GitHub account binding (PAT stored host-side in ~/.dsh/.credentials.yaml)
 *  - central repo (dsh-dotfiles): bind / create / push / pull
 *  - per-workspace sync plan: mode, repo binding (pick or one-click create),
 *    push / pull / status
 *
 * No build chain: served by client-modules at /plugins/<id>/client.js.
 */
window.__ModuleLoader__.load({
	id: "dsh-git-sync",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");

		// ------------------------------------------------------------------
		// Locale
		// ------------------------------------------------------------------
		const NS = "dsh-git-sync";
		const zh = {
			nav: "Git 同步",
			title: "Git 同步",
			desc: "工作区对话/文件的多端同步（git 传输）"
		};
		const en = {
			nav: "Git Sync",
			title: "Git Sync",
			desc: "Multi-device sync of workspace conversations/files over git"
		};

		// ------------------------------------------------------------------
		// Styles (injected once; stable non-hash classes)
		// ------------------------------------------------------------------
		const CSS = `
.dsh-gitsync-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
  background: var(--dsw-alias-bg-base);
}
.dsh-gitsync-title { font-size: 0.875rem; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-gitsync-desc { font-size: 0.75rem; color: var(--dsw-alias-label-secondary); }
.dsh-gitsync-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-gitsync-label { font-size: 0.75rem; color: var(--dsw-alias-label-secondary); flex: none; }
.dsh-gitsync-input {
  font-size: 0.75rem; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-float); border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px; padding: 3px 8px; min-width: 0; flex: 1 1 180px;
}
.dsh-gitsync-select {
  font-size: 0.75rem; color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-float); border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px; padding: 3px 6px; min-width: 0; flex: 1 1 160px;
}
.dsh-gitsync-acc { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-gitsync-acc-login { font-size: 0.75rem; font-weight: 600; color: var(--dsw-alias-state-success-primary); }
.dsh-gitsync-central {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
}
.dsh-gitsync-ws {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px;
}
.dsh-gitsync-ws-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-gitsync-ws-title { font-size: 0.8125rem; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-gitsync-ws-path { font-size: 0.6875rem; color: var(--dsw-alias-label-tertiary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-gitsync-badge { font-size: 0.6875rem; padding: 1px 8px; border-radius: 999px; flex: none; }
.dsh-gitsync-badge-ok { background: var(--dsw-alias-state-success-soft, rgba(0,150,80,.12)); color: var(--dsw-alias-state-success-primary); }
.dsh-gitsync-badge-ahead { background: var(--dsw-alias-state-info-soft, rgba(40,120,255,.12)); color: var(--dsw-alias-state-info-primary); }
.dsh-gitsync-badge-behind { background: var(--dsw-alias-state-warning-soft, rgba(220,140,0,.14)); color: var(--dsw-alias-state-warning-primary); }
.dsh-gitsync-badge-mute { background: var(--dsw-alias-bg-float); color: var(--dsw-alias-label-tertiary); }
.dsh-gitsync-badge-err { background: var(--dsw-alias-state-error-soft, rgba(220,60,60,.12)); color: var(--dsw-alias-state-error-primary); }
.dsh-gitsync-btn {
  font-size: 0.75rem; color: var(--dsw-alias-label-primary); cursor: pointer;
  background: var(--dsw-alias-button-tool-bar-fill); border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px; padding: 3px 10px; flex: none;
}
.dsh-gitsync-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-gitsync-btn:disabled { opacity: .5; cursor: default; }
.dsh-gitsync-btn-primary { color: var(--dsw-alias-state-info-primary); }
.dsh-gitsync-notice { font-size: 0.75rem; line-height: 1.5; }
.dsh-gitsync-notice-err { color: var(--dsw-alias-state-error-primary); }
.dsh-gitsync-notice-ok { color: var(--dsw-alias-state-success-primary); }
.dsh-gitsync-empty { font-size: 0.75rem; color: var(--dsw-alias-label-tertiary); padding: 4px 0; }
.dsh-gitsync-hint { font-size: 0.6875rem; color: var(--dsw-alias-label-tertiary); }
`;

		let cssInjected = false;
		function injectCss() {
			if (cssInjected) return;
			cssInjected = true;
			const tag = document.createElement("style");
			tag.setAttribute("data-dsh-gitsync", "1");
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		// ------------------------------------------------------------------
		// Host API
		// ------------------------------------------------------------------
		const TRANSPORT_ERROR = { code: "internal", message: "dsh-git-sync route unavailable" };
		async function post(path, payload) {
			let response;
			try {
				response = await fetch(path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(payload)
				});
			} catch {
				return { ok: false, error: TRANSPORT_ERROR };
			}
			try {
				const envelope = await response.json();
				if (typeof envelope !== "object" || envelope === null) return { ok: false, error: TRANSPORT_ERROR };
				if (envelope.ok === true) return { ok: true, value: envelope.value };
				return { ok: false, error: envelope.error ?? TRANSPORT_ERROR };
			} catch {
				return { ok: false, error: TRANSPORT_ERROR };
			}
		}

		// ------------------------------------------------------------------
		// Helpers
		// ------------------------------------------------------------------
		function repoName(url) {
			if (typeof url !== "string" || url === "") return "";
			const m = /[:/]([^/:]+)\.git$/.exec(url);
			return m ? m[1] : url;
		}

		function sanitizeRepo(name) {
			const s = String(name).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/-+/g, "-");
			return ("dsh-" + s).slice(0, 100);
		}

		// `remote` is the configured URL string; `remoteStatus` is the fetch
		// compare result ({ok, ahead, behind} | {ok:false, error} | null).
		function badgeOf(item) {
			const rs = item.remoteStatus;
			if (!item.remote) return { text: "未配置", tone: "mute" };
			if (item.gitRoot === null) return { text: "非 git 仓库", tone: "mute" };
			if (rs && rs.ok === false) return { text: "远程检查失败", tone: "err" };
			if (rs && rs.ok) {
				if (rs.ahead > 0 && rs.behind > 0) return { text: `↑${rs.ahead} ↓${rs.behind}`, tone: "behind" };
				if (rs.behind > 0) return { text: "↓ 远程有新内容", tone: "behind" };
				if (rs.ahead > 0) return { text: `↑ 本地领先 ${rs.ahead}`, tone: "ahead" };
				return { text: "✓ 已同步", tone: "ok" };
			}
			return { text: "未同步", tone: "mute" };
		}

		function centralBadgeOf(central) {
			if (!central || !central.bound) return { text: "未绑定", tone: "mute" };
			if (central.remote && central.remote.ok === false) return { text: "远程检查失败", tone: "err" };
			if (central.remote && central.remote.ok) {
				if (central.remote.behind > 0) return { text: "↓ 远程有新内容", tone: "behind" };
				if (central.remote.ahead > 0) return { text: `↑ 本地领先 ${central.remote.ahead}`, tone: "ahead" };
				return { text: "✓ 已同步", tone: "ok" };
			}
			return { text: "已绑定", tone: "ok" };
		}

		// ------------------------------------------------------------------
		// Settings card
		// ------------------------------------------------------------------
		function GitSyncSettingsCard() {
			const [items, setItems] = react.useState(null);
			const [bind, setBind] = react.useState(null);
			const [account, setAccount] = react.useState(null);
			const [repos, setRepos] = react.useState(null);
			const [central, setCentral] = react.useState(null);
			const [error, setError] = react.useState("");
			const [notice, setNotice] = react.useState(null);
			const [busy, setBusy] = react.useState({});
			const [drafts, setDrafts] = react.useState({});
			const [tokenDraft, setTokenDraft] = react.useState("");
			const [missing, setMissing] = react.useState(null);
			const [clonePath, setClonePath] = react.useState("");
			const [cloneRepo, setCloneRepo] = react.useState("");

			const markBusy = (key, value) => setBusy((b) => ({ ...b, [key]: value }));

			const refreshReposAndCentral = react.useCallback(async () => {
				const [r, c] = await Promise.all([
					post("/dsh-git-sync/github/repos", {}),
					post("/dsh-git-sync/central/status", {})
				]);
				setRepos(r.ok ? r.value : null);
				setCentral(c.ok ? c.value : null);
			}, []);

			const refresh = react.useCallback(async () => {
				setError("");
				const [w, c, m] = await Promise.all([
					post("/dsh-git-sync/workspaces", {}),
					post("/dsh-git-sync/config", {}),
					post("/dsh-git-sync/github/me", {})
				]);
				if (w.ok) setItems(w.value);
				else setError(w.error?.message ?? "工作区列表加载失败");
				if (c.ok) setBind(c.value.bind);
				if (m.ok) {
					setAccount(m.value);
					if (m.value.login) await refreshReposAndCentral();
				}
			}, [refreshReposAndCentral]);

			react.useEffect(() => {
				refresh();
			}, [refresh]);

			const doLogin = async () => {
				const token = tokenDraft.trim();
				if (token === "") return;
				markBusy("login", true);
				const r = await post("/dsh-git-sync/github/token", { token });
				markBusy("login", false);
				if (r.ok) {
					setTokenDraft("");
					setNotice({ tone: "ok", text: `已登录 GitHub：@${r.value.login}` });
					setAccount({ login: r.value.login, name: r.value.name });
					await refreshReposAndCentral();
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "登录失败" });
				}
			};

			const saveBind = async (patch) => {
				markBusy("bind", true);
				const r = await post("/dsh-git-sync/config", { bind: { ...(bind ?? {}), ...patch } });
				markBusy("bind", false);
				if (r.ok) {
					setBind(r.value.bind);
					return true;
				}
				setNotice({ tone: "err", text: r.error?.message ?? "保存失败" });
				return false;
			};

			const bindCentral = async (sshUrl) => {
				if (await saveBind({ centralRepo: sshUrl })) {
					setNotice({ tone: "ok", text: "中央仓库已绑定" });
					const c = await post("/dsh-git-sync/central/status", {});
					if (c.ok) setCentral(c.value);
				}
			};

			const createCentral = async () => {
				markBusy("central-create", true);
				const r = await post("/dsh-git-sync/github/create", { name: "dsh-dotfiles" });
				markBusy("central-create", false);
				if (r.ok) await bindCentral(r.value.sshUrl);
				else setNotice({ tone: "err", text: r.error?.message ?? "创建失败" });
			};

			const centralPush = async () => {
				markBusy("central-push", true);
				const r = await post("/dsh-git-sync/central/push", {});
				markBusy("central-push", false);
				if (r.ok) {
					setNotice({ tone: "ok", text: `中央配置已推送（预设 ${r.value.presets} 个 / 插件 ${r.value.plugins} 个）` });
					const c = await post("/dsh-git-sync/central/status", {});
					if (c.ok) setCentral(c.value);
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "推送失败" });
				}
			};

			const centralPull = async () => {
				markBusy("central-pull", true);
				const r = await post("/dsh-git-sync/central/pull", {});
				markBusy("central-pull", false);
				if (r.ok) {
					const applied = r.value.appliedSettings ? `；settings.yaml 已应用${r.value.backup ? `（原文件备份为 ${r.value.backup}）` : ""}` : "";
					const missingText = r.value.missing && r.value.missing.length > 0 ? `；本机缺少插件 ${r.value.missing.length} 个` : "";
					setNotice({ tone: r.value.missing && r.value.missing.length > 0 ? "ok" : "ok", text: `中央配置已拉取${applied}${missingText}` });
					setMissing(r.value.missing && r.value.missing.length > 0 ? r.value.missing : null);
					const c = await post("/dsh-git-sync/central/status", {});
					if (c.ok) setCentral(c.value);
				} else {
					const hint = r.error?.hint ? `。${r.error.hint}` : "";
					setNotice({ tone: "err", text: (r.error?.message ?? "拉取失败") + hint });
				}
			};

			const installPlugin = async (p) => {
				if (!p.source) return;
				markBusy("install:" + p.name, true);
				const r = await post("/dsh-git-sync/plugin/install", { source: p.source });
				markBusy("install:" + p.name, false);
				if (r.ok) {
					setNotice({ tone: "ok", text: `已安装 ${p.name}，重启 DSH 后生效` });
					setMissing((m) => (m === null ? null : m.filter((x) => x.name !== p.name)));
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "安装失败" });
				}
			};

			const saveWorkspace = async (path, patch) => {
				markBusy("save:" + path, true);
				const r = await post("/dsh-git-sync/config", { workspacePath: path, patch });
				markBusy("save:" + path, false);
				if (r.ok) {
					setNotice({ tone: "ok", text: "配置已保存" });
					refresh();
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "保存失败" });
				}
			};

			/** New-device flow: clone a sync repo to a chosen local path, register
			 * the workspace, and restore sessions with headers rewritten to the
			 * local path (cross-device continuation). */
			const doClone = async () => {
				const path = clonePath.trim();
				if (path === "") { setNotice({ tone: "err", text: "请填写本机工作区路径" }); return; }
				if (cloneRepo === "") { setNotice({ tone: "err", text: "请选择要克隆的仓库" }); return; }
				markBusy("clone", true);
				const r = await post("/dsh-git-sync/workspace/clone", { remote: cloneRepo, path });
				markBusy("clone", false);
				if (r.ok) {
					const extra = r.value.requiresRestart ? "（重启 DSH 后会话可见）" : "";
					setNotice({ tone: "ok", text: `已克隆并拉取 ${r.value.restored} 个会话到 ${path}${extra}` });
					setClonePath("");
					await refresh();
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "克隆失败" });
				}
			};

			const createWorkspaceRepo = async (item) => {
				const name = sanitizeRepo(item.title || "workspace");
				markBusy("create:" + item.path, true);
				const r = await post("/dsh-git-sync/github/create", { name });
				markBusy("create:" + item.path, false);
				if (r.ok) await saveWorkspace(item.path, { remote: r.value.sshUrl, branch: item.branch });
				else setNotice({ tone: "err", text: r.error?.message ?? "创建失败" });
			};

			const doPush = async (item) => {
				markBusy("push:" + item.path, true);
				const r = await post("/dsh-git-sync/push", { path: item.path });
				markBusy("push:" + item.path, false);
				if (r.ok) {
					setNotice({ tone: "ok", text: item.mode === "all" ? "已推送工作区全部文件" : `已推送 ${r.value.sessions} 个会话` });
					refresh();
				} else {
					setNotice({ tone: "err", text: r.error?.message ?? "推送失败" });
				}
			};

			const doPull = async (item) => {
				markBusy("pull:" + item.path, true);
				const r = await post("/dsh-git-sync/pull", { path: item.path });
				markBusy("pull:" + item.path, false);
				if (r.ok) {
					const extra = r.value.requiresRestart ? "（重启 DSH 后新会话可见）" : "";
					setNotice({ tone: "ok", text: item.mode === "all" ? "已拉取工作区更新" : `已拉取 ${r.value.sessions} 个会话${extra}` });
					refresh();
				} else {
					const hint = r.error?.hint ? `。${r.error.hint}` : "";
					setNotice({ tone: "err", text: (r.error?.message ?? "拉取失败") + hint });
				}
			};

			const draft = (path, field) => drafts[path + ":" + field] ?? "";
			const setDraft = (path, field, value) => setDrafts((d) => ({ ...d, [path + ":" + field]: value }));

			const loggedIn = account && account.login;
			const centralRepoName = bind?.centralRepo ? repoName(bind.centralRepo) : null;
			const centralBadge = centralBadgeOf(central);

			return react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-card", children: [
				react_jsx_runtime.jsx("div", { className: "dsh-gitsync-title", children: "Git 同步" }),
				react_jsx_runtime.jsx("div", { className: "dsh-gitsync-desc", children: "工作区对话/文件多端同步；GitHub token 仅存本机用于 API（识别/创建仓库），git 传输走 SSH" }),

				// -------- account --------
				react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-acc", children: [
					react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "GitHub 账号" }),
					loggedIn
						? react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, { children: [
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-acc-login", children: "@" + account.login }),
							react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn", onClick: refreshReposAndCentral, children: "刷新仓库" })
						] })
						: react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, { children: [
							react_jsx_runtime.jsx("input", {
								className: "dsh-gitsync-input",
								type: "password",
								placeholder: "GitHub PAT（需 repo 权限；仅存本机 .credentials.yaml）",
								value: tokenDraft,
								onChange: (e) => setTokenDraft(e.target.value)
							}),
							react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn dsh-gitsync-btn-primary", disabled: busy["login"] || tokenDraft.trim() === "", onClick: doLogin, children: busy["login"] ? "登录中…" : "登录" })
						] })
				] }),

				// -------- central repo --------
				react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-central", children: [
					react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
						react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "中央仓库 (dsh-dotfiles)" }),
						react_jsx_runtime.jsx("span", { className: "dsh-gitsync-badge dsh-gitsync-badge-" + centralBadge.tone, children: centralBadge.text })
					] }),
					!loggedIn
						? react_jsx_runtime.jsx("span", { className: "dsh-gitsync-hint", children: "登录 GitHub 后绑定/创建中央仓库（账号级配置：预设清单、插件清单、settings.yaml）" })
						: centralRepoName
							? react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
								react_jsx_runtime.jsx("span", { className: "dsh-gitsync-ws-title", children: centralRepoName }),
								react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn dsh-gitsync-btn-primary", disabled: busy["central-push"], onClick: centralPush, children: busy["central-push"] ? "推送中…" : "推送" }),
								react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn dsh-gitsync-btn-primary", disabled: busy["central-pull"], onClick: centralPull, children: busy["central-pull"] ? "拉取中…" : "拉取" })
							] })
							: react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
								react_jsx_runtime.jsx("select", {
									className: "dsh-gitsync-select",
									value: "",
									onChange: (e) => { if (e.target.value) bindCentral(e.target.value); },
									children: [
										react_jsx_runtime.jsx("option", { value: "", children: "选择已有仓库…" }),
										...(repos ?? []).filter((r) => r.sync).map((r) => react_jsx_runtime.jsx("option", { value: r.sshUrl, children: r.name }, r.name))
									]
								}),
								react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn", disabled: busy["central-create"], onClick: createCentral, children: busy["central-create"] ? "创建中…" : "创建 dsh-dotfiles" })
							] })
				] }),

				// -------- missing plugins (from central pull) --------
				missing !== null && missing.length > 0
					? react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-central", children: [
						react_jsx_runtime.jsx("div", { className: "dsh-gitsync-row", children: [
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "需要安装的插件" }),
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-hint", children: "安装后重启 DSH 生效" })
						] }),
						...missing.map((p) => react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-ws-title", children: p.name }),
							p.source
								? react_jsx_runtime.jsx("button", {
									className: "dsh-gitsync-btn dsh-gitsync-btn-primary",
									disabled: busy["install:" + p.name],
									onClick: () => installPlugin(p),
									children: busy["install:" + p.name] ? "安装中…" : "一键安装"
								})
								: react_jsx_runtime.jsx("span", { className: "dsh-gitsync-hint", children: "（清单无来源，请手动安装）" })
						] }, p.name))
					] })
					: null,

				// -------- new-device clone (workspace folder not on this machine yet) --------
				loggedIn
					? react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-central", children: [
						react_jsx_runtime.jsx("div", { className: "dsh-gitsync-row", children: [
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "新设备：克隆工作区" }),
							react_jsx_runtime.jsx("span", { className: "dsh-gitsync-hint", children: "把远程工作区克隆到本机路径，并自动导入会话（会话路径会改写为本机路径）" })
						] }),
						react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
							react_jsx_runtime.jsx("input", {
								className: "dsh-gitsync-input",
								placeholder: "本机工作区路径（如 D:\\projects\\my-workspace，须为空或不存在）",
								value: clonePath,
								onChange: (e) => setClonePath(e.target.value)
							}),
							react_jsx_runtime.jsxs("select", {
								className: "dsh-gitsync-select",
								value: cloneRepo,
								onChange: (e) => setCloneRepo(e.target.value),
								children: [
									react_jsx_runtime.jsx("option", { value: "", children: "选择同步仓库…" }),
									...(repos ?? []).filter((r) => r.sync).map((r) => react_jsx_runtime.jsx("option", { value: r.sshUrl, children: r.name }, r.name))
								]
							}),
							react_jsx_runtime.jsx("button", {
								className: "dsh-gitsync-btn dsh-gitsync-btn-primary",
								disabled: busy["clone"],
								onClick: doClone,
								children: busy["clone"] ? "克隆中…" : "克隆并拉取会话"
							})
						] })
					] })
					: null,

				// -------- workspaces --------
				react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
					react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "工作区" }),
					react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn", disabled: items === null, onClick: refresh, children: "刷新状态" })
				] }),

				error !== "" ? react_jsx_runtime.jsx("div", { className: "dsh-gitsync-notice dsh-gitsync-notice-err", children: error }) : null,
				notice !== null ? react_jsx_runtime.jsx("div", { className: "dsh-gitsync-notice dsh-gitsync-notice-" + notice.tone, children: notice.text }) : null,

				items === null
					? react_jsx_runtime.jsx("div", { className: "dsh-gitsync-empty", children: "加载中…" })
					: items.length === 0
						? react_jsx_runtime.jsx("div", { className: "dsh-gitsync-empty", children: "暂无工作区" })
						: items.map((item) => {
							const badge = badgeOf(item);
							return react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-ws", children: [
								react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-ws-head", children: [
									react_jsx_runtime.jsx("span", { className: "dsh-gitsync-ws-title", children: item.title || "未命名" }),
									item.name && item.name !== "" ? react_jsx_runtime.jsx("span", { className: "dsh-gitsync-badge dsh-gitsync-badge-mute", children: item.name }) : null,
									react_jsx_runtime.jsx("span", { className: "dsh-gitsync-badge dsh-gitsync-badge-" + badge.tone, children: badge.text }),
									react_jsx_runtime.jsx("span", { className: "dsh-gitsync-ws-path", children: item.path })
								] }),
								react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
									react_jsx_runtime.jsxs("select", {
										className: "dsh-gitsync-select",
										style: { flex: "0 1 92px" },
										value: item.mode,
										title: "同步模式",
										onChange: (e) => saveWorkspace(item.path, { mode: e.target.value }),
										children: [
											react_jsx_runtime.jsx("option", { value: "conversations", children: "仅对话" }),
											react_jsx_runtime.jsx("option", { value: "all", children: "全部文件" })
										]
									}),
									react_jsx_runtime.jsx("input", {
										className: "dsh-gitsync-input",
										style: { flex: "0 1 120px" },
										placeholder: "逻辑名",
										title: "跨设备一致的会话镜像目录名（默认取远程仓库名）",
										value: draft(item.path, "name") !== "" ? draft(item.path, "name") : (typeof item.name === "string" ? item.name : ""),
										onChange: (e) => setDraft(item.path, "name", e.target.value),
										onBlur: () => {
											const v = draft(item.path, "name");
											if (v !== "" && v !== item.name) saveWorkspace(item.path, { name: v });
										}
									}),
									loggedIn
										? react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, { children: [
											react_jsx_runtime.jsxs("select", {
												className: "dsh-gitsync-select",
												value: typeof item.remote === "string" ? item.remote : "",
												title: "同步仓库",
												onChange: (e) => { if (e.target.value) saveWorkspace(item.path, { remote: e.target.value, branch: item.branch }); },
												children: [
													react_jsx_runtime.jsx("option", { value: "", children: typeof item.remote === "string" && item.remote !== "" ? repoName(item.remote) : "选择仓库…" }),
													...(repos ?? []).filter((r) => r.sync).map((r) => react_jsx_runtime.jsx("option", { value: r.sshUrl, children: r.name }, r.name))
												]
											}),
											react_jsx_runtime.jsx("button", {
												className: "dsh-gitsync-btn",
												disabled: busy["create:" + item.path],
												onClick: () => createWorkspaceRepo(item),
												children: busy["create:" + item.path] ? "创建中…" : `创建 ${sanitizeRepo(item.title || "workspace")}`
											})
										] })
										: react_jsx_runtime.jsxs(react_jsx_runtime.Fragment, { children: [
											react_jsx_runtime.jsx("input", {
												className: "dsh-gitsync-input",
												placeholder: "远程仓库 URL（或登录 GitHub 自动选择）",
												value: draft(item.path, "remote") !== "" ? draft(item.path, "remote") : (item.remote !== "" ? item.remote : ""),
												onChange: (e) => setDraft(item.path, "remote", e.target.value)
											}),
											react_jsx_runtime.jsx("button", {
												className: "dsh-gitsync-btn",
												disabled: busy["save:" + item.path],
												onClick: () => saveWorkspace(item.path, { remote: draft(item.path, "remote") !== "" ? draft(item.path, "remote") : item.remote, branch: item.branch }),
												children: "保存"
											})
										] }),
									react_jsx_runtime.jsx("button", {
										className: "dsh-gitsync-btn dsh-gitsync-btn-primary",
										disabled: busy["push:" + item.path] || item.remote === "",
										onClick: () => doPush(item),
										children: busy["push:" + item.path] ? "推送中…" : "推送"
									}),
									react_jsx_runtime.jsx("button", {
										className: "dsh-gitsync-btn dsh-gitsync-btn-primary",
										disabled: busy["pull:" + item.path] || item.remote === "",
										onClick: () => doPull(item),
										children: busy["pull:" + item.path] ? "拉取中…" : "拉取"
									})
								] })
							] }, item.path);
						})
			] });
		}

		// ------------------------------------------------------------------
		// Plugin body
		// ------------------------------------------------------------------
		const inject = ["slots", "conversation", "sessions", "locale"];

		function apply(ctx) {
			injectCss();
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-git-sync: dictionaries");
			// Settings page (settings.section list slot; root scope — register at
			// the plugin level). rc.7 turned `settings.plugin.item` into a keyed
			// slot served by host settings namespaces; `settings.section` keeps
			// the sync config reachable without host-side namespace wiring.
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "dsh-git-sync",
				order: 110,
				label: () => ctx.locale.bind(NS)("nav"),
				locale: NS
			}, GitSyncSettingsCard));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
