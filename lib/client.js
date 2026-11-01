/**
 * dsh-github-connect —— 浏览器半边。
 *
 * 形态说明（见 research/client-plugin-api.md）：DSH 的客户端插件不是 ESM，而是
 * 「经典脚本 + window.__ModuleLoader__.load({id, factory})」的 lazy-CJS 工厂；
 * 裸名只能 require 运行时种子表里的包（react / react/jsx-runtime /
 * @deepseek-ai/dsh-client-ui-primitives …）。因此本文件手写 wrapper，零打包、零 esbuild。
 *
 * 数据通道：同源 HTTP 端点 /dsh-github-connect/*（host 半边用 ctx.webServer.register 挂载）。
 * 不用自定义 RPC，是因为那需要 Typert 描述符与官方未发布的生成器产物。
 *
 * 卡片插在插件页的 plugins.item 槽位，id = dsh-github-connect（与 @perrylink/dsh-github
 * 的卡片并存，互不替换）。
 */
window.__ModuleLoader__.load({
	id: "dsh-github-connect",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		const h = React.createElement;
		const { useCallback, useEffect, useRef, useState } = React;

		/** 本地化命名空间。 */
		const NS = "dsh-github-connect";
		/** host 端点前缀。 */
		const ENDPOINT = "/dsh-github-connect";
		/** 自定义头：让跨源简单请求无法命中（会触发预检并被浏览器拦下）。 */
		const HEADER_NAME = "x-dsh-github-connect";
		const HEADERS = { "x-dsh-github-connect": "1" };

		/**
		 * 卡片自身的构建标记，显示在页脚。
		 *
		 * 存在的理由：这个半边没有构建步骤、也读不到 package.json，而「界面上这版到底是新的
		 * 还是旧的」（客户端不重启就不会热更）原本只能靠猜。写上版本号之后，用户看一眼页脚
		 * 就知道看到的是哪一版；tools\boot-probe.mjs 也会核对「线上这份文件里的版本 ==
		 * package.json 里的版本」。改动这里要同步 package.json（test/client.test.mjs 有断言）。
		 */
		const VERSION = "0.1.0";
		const BUILD_MARK = `dsh-github-connect v${VERSION}`;

		/** 中文文案。 */
		const zh = {
			title: "GitHub 连接",
			subtitle: "用浏览器授权连接 GitHub，令牌直接写进凭据库。",
			connected: "已连接",
			disconnected: "未连接",
			waiting: "等待授权",
			connect: "连接 GitHub",
			reconnect: "重新授权",
			disconnect: "断开",
			disconnecting: "断开中…",
			starting: "正在申请设备码…",
			refreshing: "刷新中…",
			refresh: "刷新状态",
			copyCode: "复制用户码",
			copied: "已复制",
			copyLink: "复制授权链接",
			openPage: "打开授权页",
			userCodeLabel: "用户码",
			codeHint: "授权页会自动打开，用户码也已复制；输入框为空就按 Ctrl+V。",
			expiresAt: "剩余",
			identityLabel: "身份",
			scopesLabel: "权限",
			refLabel: "凭据引用",
			flowLabel: "授权流程",
			flowDevice: "设备授权",
			flowCallback: "本地回调（零输入）",
			cancel: "取消",
			noToken: "还没有令牌。点下面的按钮，浏览器会跳出 GitHub 授权页。",
			errorPrefix: "出错了：",
			revokeHint: "要彻底撤销，去 GitHub 的 Applications 设置里删除授权。",
		};

		/** 英文文案。 */
		const en = {
			title: "GitHub connection",
			subtitle: "Authorize in the browser; the token goes straight into the credential store.",
			connected: "Connected",
			disconnected: "Not connected",
			waiting: "Waiting for authorization",
			connect: "Connect GitHub",
			reconnect: "Re-authorize",
			disconnect: "Disconnect",
			disconnecting: "Disconnecting…",
			starting: "Requesting a device code…",
			refreshing: "Refreshing…",
			refresh: "Refresh",
			copyCode: "Copy code",
			copied: "Copied",
			copyLink: "Copy link",
			openPage: "Open authorization page",
			userCodeLabel: "User code",
			codeHint: "The page opens automatically and the code is already copied; press Ctrl+V if the field is empty.",
			expiresAt: "Left",
			identityLabel: "Account",
			scopesLabel: "Scopes",
			refLabel: "Credential ref",
			flowLabel: "Flow",
			flowDevice: "Device",
			flowCallback: "Local callback (no typing)",
			cancel: "Cancel",
			noToken: "No token yet. Click below and GitHub's authorization page opens in your browser.",
			errorPrefix: "Error: ",
			revokeHint: "To revoke it completely, delete the authorization in GitHub's Applications settings.",
		};

		/** 调 host 端点；非 2xx 或 ok:false 都当失败。 */
		async function request(path, method = "GET") {
			const response = await fetch(`${ENDPOINT}${path}`, {
				method,
				headers: HEADERS,
				credentials: "same-origin",
				cache: "no-store",
			});
			let payload;
			try {
				payload = await response.json();
			} catch {
				payload = {};
			}
			if (response.ok !== true || payload.ok === false) {
				throw new Error(payload.error ?? `HTTP ${response.status}`);
			}
			return payload;
		}

		/** 复制文本：优先剪贴板 API，失败退回 textarea + execCommand。 */
		async function copyText(text) {
			if (text === undefined || text === "") return false;
			try {
				await navigator.clipboard.writeText(text);
				return true;
			} catch {
				try {
					const area = document.createElement("textarea");
					area.value = text;
					area.setAttribute("readonly", "");
					area.style.position = "fixed";
					area.style.top = "-1000px";
					area.style.opacity = "0";
					document.body.appendChild(area);
					area.select();
					// execCommand 失败时不抛错、只返回 false —— 不能当成功糊弄过去。
					const done = document.execCommand("copy") === true;
					area.remove();
					return done;
				} catch {
					return false;
				}
			}
		}

		const styles = {
			root: { display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px", lineHeight: 1.5 },
			row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
			title: { fontSize: "14px", fontWeight: 600 },
			dot: (color) => ({ width: "8px", height: "8px", borderRadius: "999px", backgroundColor: color, flex: "0 0 auto" }),
			muted: { opacity: 0.65 },
			code: {
				fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace",
				fontSize: "22px",
				fontWeight: 600,
				letterSpacing: "2px",
				padding: "8px 12px",
				borderRadius: "8px",
				border: "1px solid rgba(127,127,127,0.35)",
				userSelect: "all",
			},
			error: { color: "#c0392b" },
			summary: { display: "flex", alignItems: "center", gap: "6px" },
		};

		/**
		 * Mount the card.
		 * @param ctx - the browser plugin context.
		 */
		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-github-connect: dictionaries");

			/** 状态 + 动作，全部走 host 端点。 */
			function useConnection() {
				const [snapshot, setSnapshot] = useState(undefined);
				const [error, setError] = useState(undefined);
				const [busy, setBusy] = useState(undefined);
				const [copied, setCopied] = useState(undefined);
				/** 只在「等待授权」期间轮询：空闲时一次请求都不发。 */
				const [watching, setWatching] = useState(false);
				const copiedTimer = useRef(undefined);

				const accept = useCallback((payload, previous) => {
					const status = payload.status;
					setSnapshot({ status, config: payload.config ?? previous?.config });
					setWatching(status?.pending !== undefined);
				}, []);

				const load = useCallback(async () => {
					try {
						accept(await request("/status"));
						setError(undefined);
					} catch (caught) {
						setError(caught.message);
					}
				}, [accept]);

				useEffect(() => {
					void load();
				}, [load]);

				// 轻量轮询：/peek 只读缓存、不联网，所以 1.5s 一次也不心疼；
				// 但只在等待授权时开着，免得常驻的卡片一直打扰宿主。
				useEffect(() => {
					if (watching !== true) return undefined;
					let alive = true;
					let inFlight = false;
					const timer = setInterval(async () => {
						if (inFlight) return; // 慢请求时不要叠加
						inFlight = true;
						try {
							const payload = await request("/peek");
							if (!alive) return;
							accept(payload, snapshot);
							setError(undefined);
						} catch {
							/* 瞬时失败忽略，下一轮再来 */
						} finally {
							inFlight = false;
						}
					}, 1500);
					return () => {
						alive = false;
						clearInterval(timer);
					};
					// snapshot 只当 config 的兜底用，刻意不进依赖，免得每次轮询重建定时器。
				}, [watching, accept]);

				// 卸载时清掉「已复制」的复位定时器。
				useEffect(
					() => () => {
						if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current);
					},
					[],
				);

				/** 闪一下「已复制」，2 秒后复位（重复调用不会叠加多个定时器）。 */
				const flash = useCallback((label) => {
					if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current);
					setCopied(label);
					copiedTimer.current = setTimeout(() => setCopied(undefined), 2000);
				}, []);

				const act = useCallback(
					async (path, label) => {
						setBusy(label);
						try {
							const payload = await request(path, "POST");
							setError(undefined);
							if (payload.status !== undefined) accept(payload);
							else await load();
						} catch (caught) {
							setError(caught.message);
						} finally {
							setBusy(undefined);
						}
					},
					[accept, load],
				);

				return { snapshot, error, busy, copied, setCopied: flash, load, act };
			}

			/** 授权倒计时（秒）。 */
			function useRemaining(expiresAt) {
				const [remaining, setRemaining] = useState(undefined);
				useEffect(() => {
					if (!Number.isFinite(expiresAt)) {
						setRemaining(undefined);
						return undefined;
					}
					const update = () => setRemaining(Math.max(0, Math.round((expiresAt - Date.now()) / 1000)));
					update();
					const timer = setInterval(update, 1000);
					return () => clearInterval(timer);
				}, [expiresAt]);
				return remaining;
			}

			/**
			 * 同一次授权只自动打开一次授权页、只写一次剪贴板。
			 *
			 * 用模块作用域而不是 useRef：插件详情页会**同时**挂载 summary 与 page 两个
			 * Card 实例（插件页的 list 槽两个 outlet 各渲染一份），各自记一份就会在一次
			 * 授权里弹出两个授权页。
			 */
			let autoOpenedFor;

			function Card(props) {
				const connection = useConnection();
				const status = connection.snapshot?.status;
				const config = connection.snapshot?.config;
				const pending = status?.pending;
				const connected = status?.connected === true;
				const remaining = useRemaining(pending?.expiresAt);

				// 拿到设备码就自动打开授权页 + 复制用户码（用户零输入、零切换）。
				useEffect(() => {
					if (pending === undefined) return;
					const key = pending.userCode === undefined || pending.userCode === "" ? pending.authorizeUrl : pending.userCode;
					if (key === undefined || key === null || key === "") return;
					if (autoOpenedFor === key) return;
					autoOpenedFor = key;
					try {
						window.open(pending.authorizeUrl, "_blank", "noopener");
					} catch {
						/* 弹窗被拦就退化成「打开授权页」按钮 */
					}
					if (pending.userCode !== undefined && pending.userCode !== "") {
						void copyText(pending.userCode).then((done) => connection.setCopied(done ? t("copied") : undefined));
					}
				}, [pending?.userCode, pending?.authorizeUrl]);

				const copy = async (text, label) => {
					const done = await copyText(text);
					connection.setCopied(done ? label : undefined);
					setTimeout(() => connection.setCopied(undefined), 2000);
				};

				// 插件页列表里的一行：只报状态。
				if (props?.view === "summary") {
					const color = connected ? "#2ecc71" : pending !== undefined ? "#f1c40f" : "#95a5a6";
					const text = connected
						? `${t("connected")}${status?.login === undefined ? "" : ` · ${status.login}`}`
						: pending !== undefined
							? `${t("waiting")} · ${pending.userCode || t("flowCallback")}`
							: t("disconnected");
					return h("span", { style: styles.summary }, [
						h("span", { key: "dot", style: styles.dot(color) }),
						h("span", { key: "text" }, text),
					]);
				}

				const button = (label, onClick, options = {}) =>
					h(
						primitives.Button,
						{
							key: label,
							variant: options.variant ?? "outline",
							size: "sm",
							disabled: options.disabled === true,
							onClick,
						},
						label,
					);

				const lines = [];
				if (connection.error !== undefined) {
					lines.push(h("div", { key: "error", style: styles.error }, `${t("errorPrefix")}${connection.error}`));
				}
				if (status?.error !== undefined) {
					lines.push(h("div", { key: "statusError", style: styles.muted }, status.error));
				}

				lines.push(
					h("div", { key: "head", style: styles.row }, [
						h("div", { key: "title", style: styles.title }, t("title")),
						h("span", { key: "dot", style: styles.dot(connected ? "#2ecc71" : pending !== undefined ? "#f1c40f" : "#95a5a6") }),
						h("span", { key: "state" }, connected ? t("connected") : pending !== undefined ? t("waiting") : t("disconnected")),
						h("span", { key: "spacer", style: { flex: "1 1 auto" } }),
						button(t("refresh"), () => void connection.load(), { disabled: connection.busy !== undefined }),
					]),
				);

				if (connected) {
					const facts = [];
					if (status.login !== undefined) facts.push(`${t("identityLabel")}：${status.login}`);
					if (status.scopes !== undefined) facts.push(`${t("scopesLabel")}：${status.scopes}`);
					if (config?.refName !== undefined) facts.push(`${t("refLabel")}：${config.refName}`);
					lines.push(h("div", { key: "facts", style: styles.muted }, facts.join(" · ")));
					lines.push(
						h("div", { key: "actions", style: styles.row }, [
							button(t("reconnect"), () => void connection.act("/start", t("starting")), {
								disabled: connection.busy !== undefined,
								variant: "primary",
							}),
							button(connection.busy === t("disconnecting") ? t("disconnecting") : t("disconnect"), () => void connection.act("/disconnect", t("disconnecting")), {
								disabled: connection.busy !== undefined,
							}),
						]),
					);
					lines.push(h("div", { key: "revoke", style: styles.muted }, t("revokeHint")));
				} else if (pending !== undefined) {
					lines.push(h("div", { key: "codeLabel", style: styles.muted }, t("userCodeLabel")));
					lines.push(h("div", { key: "code", style: styles.code }, pending.userCode === "" ? t("flowCallback") : pending.userCode));
					lines.push(
						h("div", { key: "codeActions", style: styles.row }, [
							pending.userCode === ""
								? null
								: button(connection.copied === t("copied") ? t("copied") : t("copyCode"), () => void copy(pending.userCode, t("copied"))),
							button(t("copyLink"), () => void copy(pending.authorizeUrl, t("copied"))),
							h(
								"a",
								{ key: "open", href: pending.authorizeUrl, target: "_blank", rel: "noreferrer", style: { fontSize: "12px" } },
								t("openPage"),
							),
							remaining === undefined ? null : h("span", { key: "left", style: styles.muted }, `${t("expiresAt")} ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`),
							button(t("cancel"), () => void connection.act("/cancel", t("cancel")), { disabled: connection.busy !== undefined }),
						]),
					);
					lines.push(h("div", { key: "hint", style: styles.muted }, t("codeHint")));
				} else {
					lines.push(h("div", { key: "empty", style: styles.muted }, t("noToken")));
					lines.push(
						h("div", { key: "actions", style: styles.row }, [
							button(connection.busy === t("starting") ? t("starting") : t("connect"), () => void connection.act("/start", t("starting")), {
								disabled: connection.busy !== undefined,
								variant: "primary",
							}),
						]),
					);
				}

				if (config !== undefined) {
					const flow = config.effectiveFlow === "callback" ? t("flowCallback") : t("flowDevice");
					lines.push(
						h(
							"div",
							{ key: "footer", style: styles.muted },
							`${t("subtitle")} · ${t("flowLabel")}：${flow} · ${t("scopesLabel")}：${config.scopes} · ${BUILD_MARK}`,
						),
					);
				}

				return h("div", { style: styles.root }, lines);
			}

			ctx.effect(
				() =>
					ctx.slots.inject("plugins.item", () =>
						ctx.slots.register(
							{
								name: "plugins.item",
								id: "dsh-github-connect",
								order: 60,
								label: () => t("title"),
								locale: NS,
							},
							Card,
						),
					),
				"dsh-github-connect: plugins card",
			);
		}

		exports.NS = NS;
		exports.apply = apply;
		exports.inject = ["slots", "locale"];
		return module.exports;
	},
});
