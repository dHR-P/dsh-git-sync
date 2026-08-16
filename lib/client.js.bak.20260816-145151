/**
 * dsh-git-sync — client half (hand-written __ModuleLoader__ bundle).
 *
 * Settings card in Settings → plugin configuration (settings.plugin.item):
 *  - central repo binding (preset/plugin manifest sync, phase 3)
 *  - per-workspace sync plan: mode (conversations | all), remote, branch
 *  - push / pull / status per workspace with result feedback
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
			title: "Git 同步",
			desc: "工作区对话/文件的多端同步（git 传输）"
		};
		const en = {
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
  border-radius: 6px; padding: 3px 6px;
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
		// Status badge
		// ------------------------------------------------------------------
		function badgeOf(item) {
			if (!item.remote) return { text: "未配置", tone: "mute" };
			if (item.gitRoot === null) return { text: "非 git 仓库", tone: "mute" };
			if (item.remote.ok !== true) return { text: "远程检查失败", tone: "err" };
			if (item.remote.ahead > 0 && item.remote.behind > 0) return { text: `↑${item.remote.ahead} ↓${item.remote.behind}`, tone: "behind" };
			if (item.remote.behind > 0) return { text: `↓ 远程有新内容`, tone: "behind" };
			if (item.remote.ahead > 0) return { text: `↑ 本地领先 ${item.remote.ahead}`, tone: "ahead" };
			return { text: "✓ 已同步", tone: "ok" };
		}

		// ------------------------------------------------------------------
		// Settings card
		// ------------------------------------------------------------------
		function GitSyncSettingsCard() {
			const [items, setItems] = react.useState(null);
			const [bind, setBind] = react.useState(null);
			const [error, setError] = react.useState("");
			const [notice, setNotice] = react.useState(null);
			const [busy, setBusy] = react.useState({});
			const [drafts, setDrafts] = react.useState({});

			const refresh = react.useCallback(async () => {
				setError("");
				const [w, c] = await Promise.all([
					post("/dsh-git-sync/workspaces", {}),
					post("/dsh-git-sync/config", {})
				]);
				if (w.ok) setItems(w.value);
				else setError(w.error?.message ?? "工作区列表加载失败");
				if (c.ok) setBind(c.value.bind);
			}, []);

			react.useEffect(() => {
				refresh();
			}, [refresh]);

			const markBusy = (key, value) => setBusy((b) => ({ ...b, [key]: value }));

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

			const saveBind = async () => {
				markBusy("bind", true);
				const r = await post("/dsh-git-sync/config", {
					bind: { centralRepo: bind?.centralRepo ?? "", centralBranch: bind?.centralBranch ?? "main" }
				});
				markBusy("bind", false);
				if (r.ok) setNotice({ tone: "ok", text: "绑定已保存" });
				else setNotice({ tone: "err", text: r.error?.message ?? "保存失败" });
			};

			const draft = (path, field) => drafts[path + ":" + field] ?? "";
			const setDraft = (path, field, value) => setDrafts((d) => ({ ...d, [path + ":" + field]: value }));

			return react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-card", children: [
				react_jsx_runtime.jsx("div", { className: "dsh-gitsync-title", children: "Git 同步" }),
				react_jsx_runtime.jsx("div", { className: "dsh-gitsync-desc", children: "工作区对话/文件的多端同步；凭据走系统 git（SSH key / 凭据管理器 / PAT），插件不存密钥" }),

				// Central repo binding (phase 3 manifest sync)
				react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
					react_jsx_runtime.jsx("span", { className: "dsh-gitsync-label", children: "中央仓库" }),
					react_jsx_runtime.jsx("input", {
						className: "dsh-gitsync-input",
						placeholder: "git@github.com:user/dsh-dotfiles.git（预设/插件清单，可选）",
						value: bind === null ? "" : (bind?.centralRepo ?? ""),
						onChange: (e) => setBind((b) => ({ centralRepo: e.target.value, centralBranch: b?.centralBranch ?? "main" }))
					}),
					react_jsx_runtime.jsx("input", {
						className: "dsh-gitsync-input",
						style: { flex: "0 1 90px" },
						placeholder: "分支",
						value: bind === null ? "main" : (bind?.centralBranch ?? "main"),
						onChange: (e) => setBind((b) => ({ centralRepo: b?.centralRepo ?? "", centralBranch: e.target.value }))
					}),
					react_jsx_runtime.jsx("button", { className: "dsh-gitsync-btn", disabled: busy["bind"], onClick: saveBind, children: "保存" })
				] }),

				// Workspaces
				react_jsx_runtime.jsx("div", { className: "dsh-gitsync-row", children: [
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
									react_jsx_runtime.jsx("span", { className: "dsh-gitsync-badge dsh-gitsync-badge-" + badge.tone, children: badge.text }),
									react_jsx_runtime.jsx("span", { className: "dsh-gitsync-ws-path", children: item.path })
								] }),
								react_jsx_runtime.jsxs("div", { className: "dsh-gitsync-row", children: [
									react_jsx_runtime.jsxs("select", {
										className: "dsh-gitsync-select",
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
										placeholder: "远程仓库 URL",
										value: draft(item.path, "remote") !== "" ? draft(item.path, "remote") : (item.remote !== "" ? item.remote : ""),
										onChange: (e) => setDraft(item.path, "remote", e.target.value)
									}),
									react_jsx_runtime.jsx("button", {
										className: "dsh-gitsync-btn",
										disabled: busy["save:" + item.path],
										onClick: () => saveWorkspace(item.path, { remote: draft(item.path, "remote") !== "" ? draft(item.path, "remote") : item.remote, branch: item.branch }),
										children: "保存"
									}),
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
			// Settings card (root scope — register at the plugin level).
			ctx.slots.inject("settings.plugin.item", () => ctx.slots.register({
				name: "settings.plugin.item",
				id: "dsh-git-sync",
				order: 110,
				locale: NS
			}, GitSyncSettingsCard));
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
