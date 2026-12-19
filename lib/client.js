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
 * 卡片插在插件页的 plugins.bundle.config 槽位，key = 包名 dsh-github-connect：
 * 它渲染在本插件自己的组合包页面（描述与组件行之间），而不是「内置插件配置」分组
 * —— 后者只列官方插件（见 dsh-client-ui-manager 的 slot 契约）。
 *
 * 0.1.2 的两条硬要求（用户提的）：
 *  1. **点一下就能看到授权页**：不再在 effect 里 `window.open`（离开用户手势会被
 *     Chromium 的弹窗拦截吞掉），改成「卡片一打开就预取设备码 + 点击时让宿主调
 *     系统浏览器打开」。宿主那侧不依赖手势，也不依赖桌面壳的 window-open 策略。
 *  2. **每次尝试都有日志可查**：谁点的、码什么时候拿到的、页面是宿主打开的还是
 *     浏览器自己弹的、打开成功没有、主机可不可达、轮询到哪一步、最后连上没有。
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

		/** 包名，同时是 plugins.bundle.config 槽位的 key。 */
		const PKG = "dsh-github-connect";
		/** 本地化命名空间（与包名一致）。 */
		const NS = PKG;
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
		 * 就知道看到的是哪一版；tools\verify-installed.mjs 也会核对「线上这份文件里的版本 ==
		 * package.json 里的版本」。改动这里要同步 package.json（test/client.test.mjs 有断言）。
		 */
		const VERSION = "0.2.0";
		const BUILD_MARK = `dsh-github-connect v${VERSION}`;

		/* README_EMBED_START */
		const README_TEXT = {"zh":"# dsh-github-connect\n\n在 DeepSeek Harness（DSH）的插件页完成 GitHub 浏览器授权。令牌由 DSH 凭据库保管，其他插件和工具可以通过凭据引用使用它。插件本身不保存 GitHub 数据。\n\n## 快速开始\n\n1. 打开 **插件 → 已安装插件 → GitHub 连接**。\n2. 点 **连接 GitHub**。DSH 会用系统默认浏览器打开 GitHub 授权页，用户码也会自动复制到剪贴板。\n3. 在 GitHub 页面确认代码并点 **Authorize**。如果输入框是空的，按 `Ctrl+V` 粘贴。\n4. 回到 DSH。状态会自动变成 **已连接**，不需要手动刷新。\n\n### 页面上的操作\n\n| 状态 | 可以做什么 |\n| --- | --- |\n| 未连接 | 点 **连接 GitHub** 开始；点 **刷新状态** 重新读取授权状态。 |\n| 等待授权 | 复制显示的一次性代码，或点 **再打开一次** 打开授权页。点 **取消** 结束本次授权。 |\n| 已连接 | 查看当前账号和权限；点 **重新授权** 重新走一遍授权，或点 **断开** 删除本机凭据。 |\n\n卡片上的 **使用说明** 会打开这份文档；**排查问题** 默认折叠，里面有连接日志、授权流程和当前网络可达性。\n\n没有看到授权页时，先点 **再打开一次**。如果浏览器完全无法访问 GitHub，可以换一个可用网络或浏览器后再试；详情见 [网络不通时](#网络不通时)。\n\n想彻底撤销授权：先在卡片点 **断开**，再到 GitHub 的 **Settings → Applications** 删除 **GitHub CLI** 的授权并撤销对应令牌。\n\n## 安装\n\n需要 DSH `>=0.2.1-0 <0.3.0` 和 Node `^22.19.0 || >=24.0.0`。\n\n### 通过 DSH 插件页安装\n\n在 **插件 → 添加插件** 中选择本仓库目录（或仓库的 Git 地址），按界面提示安装并启用。装好后重启 DSH，让组合包进入插件树。\n\n### 用仓库里的安装器\n\n```powershell\ngit clone <本仓库地址>\ncd dsh-github-connect\nnode install.mjs --profile \"<profile 目录>\"\n```\n\n- 不写 `--profile` 时，默认使用 `<DSH_HOME>/profiles/desktop`。\n- 安装器会复制插件文件、写入 profile 的依赖与 bundle 列表，并备份原 `package.json`；不需要联网。\n- Windows 上也可以双击 `安装.cmd`。\n- 卸载：`node install.mjs --uninstall --profile \"<profile 目录>\"`，或双击 `卸载.cmd`。\n- 安装或卸载后需要重启 DSH。\n\n## 权限与隐私\n\n- 默认申请 OAuth 范围 `repo read:org`，可以在插件行配置的 `scopes` 中修改。这是给后续使用 GitHub 的插件和工具申请的权限；本插件自己只读取连接状态、账号名和权限列表。\n- 凭据引用默认叫 `GITHUB_TOKEN`。令牌值只写入 DSH 的用户凭据库（由 `ctx.credentials` 管理），不会出现在卡片、命令输出、连接日志或错误信息里。\n- 连接日志默认写到 `<DSH_HOME>/logs/dsh-github-connect/connect-YYYY-MM-DD.jsonl`，保留 14 天，只在本机。\n- 本仓库不包含令牌、`.credentials.yaml`、账号连接信息、个人路径、运行日志或本机 profile。\n- 发布前和发布后各做一遍隐私扫描，详见 [开发与验证](#开发与验证)。\n\n## 配置\n\n配置写在 profile 的 bundle patch 或行配置中。例如：\n\n```yaml\n- insert:\n    - id: dsh-github-connect\n      name: dsh-github-connect\n      config:\n        refName: GITHUB_TOKEN\n        scopes: repo read:org\n        flow: auto\n```\n\n| 键 | 默认值 | 说明 |\n| --- | --- | --- |\n| `refName` | `GITHUB_TOKEN` | DSH 凭据库里的引用名。 |\n| `scopes` | `repo read:org` | 向 GitHub 申请的 OAuth 范围。 |\n| `flow` | `auto` | `auto` 先试设备流再回退本地回调；也可固定为 `device` 或 `callback`。 |\n| `clientId` | GitHub CLI 的公开设备流 ID | 想使用自己的 OAuth App 时可以覆盖。 |\n| `clientSecret` | 空 | 只有部分 `callback` 流程需要；不要提交到仓库。 |\n| `githubHost` / `githubProtocol` / `githubPort` | `github.com` / `https` / `0` | GitHub Enterprise 的主机配置。 |\n| `apiHost` | `api.github.com` | 校验令牌时使用的 API 主机。 |\n| `ipCandidates` / `apiIpCandidates` | 内置列表 / 空 | 特殊网络下分别给两个主机使用的 IP 候选。 |\n| `preferDirect` | `true` | 是否先直接连接，再尝试 IP 候选。 |\n| `callbackPort` | `8919` | 本地回调流程优先使用的回环端口。 |\n| `requestTimeoutMs` | `20000` | 单次请求超时时间。 |\n\n## 其它入口\n\n### 斜杠命令\n\n没有浏览器界面的客户端可以使用：\n\n| 命令 | 作用 |\n| --- | --- |\n| `/github-connect` | 申请设备码并等待授权。 |\n| `/github-status` | 查看当前账号、权限与凭据引用。 |\n| `/github-disconnect` | 删除本机凭据引用。 |\n\n### 宿主服务\n\n```js\nctx.inject(['githubConnect'], (ctx) => {\n  const status = await ctx.githubConnect.status();\n  const cached = ctx.githubConnect.peek();\n});\n```\n\n`githubConnect` 提供 `status`、`peek`、`arm`、`claim`、`start`、`cancel`、`refresh`、`probeNetwork`、`disconnect`、`configSummary`、`logPath`。令牌值不会通过这个服务暴露。\n\n## 网络不通时\n\n部分网络会把 `github.com` 解析到不可达的地址。插件在申请设备码时会先直连，失败后并发尝试 `ipCandidates`；尝试 IP 时仍以 `github.com` 作为 TLS SNI 和 `Host`，证书仍按域名校验。可用的入口会在当前进程内记住。\n\n这套候选入口只作用于宿主侧请求。浏览器仍按系统 DNS 访问 GitHub，因此如果浏览器打不开授权页，需要换用能够访问 GitHub 的网络或浏览器。卡片里的 **排查问题** 会显示授权页主机的可达性，以及授权页是否由宿主交给系统浏览器打开。\n\n需要重新测量候选 IP 时看 [开发与验证](#开发与验证)。\n\n## 开发与验证\n\n插件分两半：\n\n- `lib/index.js` 和 `lib/*`：宿主半区，使用 Node 内置模块和 DSH 提供的 `credentials`、`webServer`、`commands` 服务；\n- `lib/client.js`：浏览器半区，使用 DSH 的模块加载器和 `plugins.bundle.config` 槽位（key 为包名 `dsh-github-connect`）。\n\n```powershell\n# 离线测试（不联网、不碰个人凭据）\nnode --test --test-isolation=none test/apply.test.mjs test/client.test.mjs `\n  test/config.test.mjs test/connection.test.mjs test/e2e.test.mjs `\n  test/log.test.mjs test/oauth.test.mjs test/opener.test.mjs test/routes.test.mjs\n\n# 改完 README 后，把中英文正文同步进详情页的说明弹窗\nnode tools/embed-readme.mjs\n\n# 确认 README 与页面内的正文一致\nnode tools/embed-readme.mjs --check\n\n# 发布前检查：包含官方测试夹具白名单和环境信息规则\nnode tools/check-privacy.mjs\n```\n\n网络探测工具（会发真实请求，请只在需要排查网络时运行）：\n\n- `node tools/probe-device-code.mjs`：测量各设备码入口的可用性；\n- `node tools/probe-doh.mjs`：检查 DoH 解析与返回地址；\n- `node tools/probe-api-verify.mjs`：测量 GitHub API 主机入口。\n\n发布脚本在 `tools/publish.mjs`，隐私检查、上传、远端逐文件核对会依次执行。它通过 GitHub API 发布，不依赖本机安装 `git`。脚本需要 `GITHUB_TOKEN` 环境变量，或者 DSH 凭据库中的同名引用。\n\n## 许可证\n\n[MIT](LICENSE)\n","en":"# dsh-github-connect\n\nConnect GitHub from DeepSeek Harness (DSH) with browser authorization. The token stays in the DSH credential store, and other plugins and tools can use it through a credential reference. The plugin does not store GitHub data itself.\n\n## Quick start\n\n1. Open **Plugins → Installed plugins → GitHub connection**.\n2. Click **Connect GitHub**. DSH opens GitHub's authorization page in your default browser and copies the user code to the clipboard.\n3. Confirm the code on GitHub and click **Authorize**. If the field is empty, press `Ctrl+V`.\n4. Return to DSH. The status changes to **Connected** automatically.\n\n### What the page offers\n\n| State | Available actions |\n| --- | --- |\n| Not connected | Click **Connect GitHub**; use **Refresh status** to read the status again. |\n| Waiting for authorization | Copy the one-time code or click **Open again** to reopen the authorization page. Click **Cancel** to end this attempt. |\n| Connected | See the account and scopes; click **Re-authorize** for a new authorization, or **Disconnect** to remove the local credential. |\n\n**Guide** on the card opens this document. **Troubleshoot** is collapsed by default and contains the connection log, flow details, and current network reachability.\n\nIf no authorization page appears, click **Open again**. If your browser cannot reach GitHub at all, try a network or browser that can; see [Troubleshooting network access](#troubleshooting-network-access).\n\nTo revoke access completely, first click **Disconnect** on the card, then remove the **GitHub CLI** authorization and its token in GitHub **Settings → Applications**.\n\n## Install\n\nRequires DSH `>=0.2.1-0 <0.3.0` and Node `^22.19.0 || >=24.0.0`.\n\n### From the DSH Plugins page\n\nIn **Plugins → Add plugin**, select this repository directory (or its Git URL) and follow the dialog to install and enable it. Restart DSH so the bundle joins the plugin tree.\n\n### With the installer in this repository\n\n```powershell\ngit clone <repository URL>\ncd dsh-github-connect\nnode install.mjs --profile \"<profile directory>\"\n```\n\n- Without `--profile`, the installer uses `<DSH_HOME>/profiles/desktop`.\n- It copies the plugin files, writes the dependency and bundle list into the profile, and backs up the previous `package.json`; it does not need network access.\n- On Windows you can double-click `安装.cmd` instead.\n- Uninstall with `node install.mjs --uninstall --profile \"<profile directory>\"`, or double-click `卸载.cmd`.\n- Restart DSH after installing or uninstalling.\n\n## Permissions and privacy\n\n- The default OAuth scopes are `repo read:org`. Change them with `scopes` in the plugin row configuration. These scopes are requested for plugins and tools that use GitHub later; this plugin itself reads only connection status, the account name, and the scope list.\n- The default credential reference is `GITHUB_TOKEN`. The token value is stored only in the DSH user credential store through `ctx.credentials`; it never appears in the card, command output, connection log, or error text.\n- Connection logs are written locally to `<DSH_HOME>/logs/dsh-github-connect/connect-YYYY-MM-DD.jsonl` and kept for 14 days.\n- This repository contains no tokens, `.credentials.yaml`, account connection details, personal paths, runtime logs, or local profile data.\n- Privacy is scanned once before publishing and again after publishing; see [Development and verification](#development-and-verification).\n\n## Configuration\n\nConfiguration belongs in the profile bundle patch or the plugin row. For example:\n\n```yaml\n- insert:\n    - id: dsh-github-connect\n      name: dsh-github-connect\n      config:\n        refName: GITHUB_TOKEN\n        scopes: repo read:org\n        flow: auto\n```\n\n| Key | Default | Meaning |\n| --- | --- | --- |\n| `refName` | `GITHUB_TOKEN` | Credential reference in the DSH credential store. |\n| `scopes` | `repo read:org` | OAuth scopes requested from GitHub. |\n| `flow` | `auto` | `auto` tries the device flow and falls back to the local callback; can be fixed to `device` or `callback`. |\n| `clientId` | GitHub CLI's public device-flow ID | Override it when using your own OAuth App. |\n| `clientSecret` | empty | Needed only for part of the callback flow; never commit it. |\n| `githubHost` / `githubProtocol` / `githubPort` | `github.com` / `https` / `0` | GitHub Enterprise host settings. |\n| `apiHost` | `api.github.com` | API host used to verify the token. |\n| `ipCandidates` / `apiIpCandidates` | built-in list / empty | IP candidates for the two hosts on unusual networks. |\n| `preferDirect` | `true` | Try a direct connection before the IP candidates. |\n| `callbackPort` | `8919` | Preferred loopback port for the local callback flow. |\n| `requestTimeoutMs` | `20000` | Timeout for one request. |\n\n## Other entry points\n\n### Slash commands\n\nClients without a browser UI can use:\n\n| Command | Purpose |\n| --- | --- |\n| `/github-connect` | Request a device code and wait for authorization. |\n| `/github-status` | Show the current account, scopes, and credential reference. |\n| `/github-disconnect` | Remove the local credential reference. |\n\n### Host service\n\n```js\nctx.inject(['githubConnect'], (ctx) => {\n  const status = await ctx.githubConnect.status();\n  const cached = ctx.githubConnect.peek();\n});\n```\n\n`githubConnect` provides `status`, `peek`, `arm`, `claim`, `start`, `cancel`, `refresh`, `probeNetwork`, `disconnect`, `configSummary`, and `logPath`. The token value is not exposed through this service.\n\n## Troubleshooting network access\n\nSome networks resolve `github.com` to an unreachable address. When requesting a device code the plugin tries a direct connection first, then races the `ipCandidates`. IP attempts keep `github.com` as the TLS SNI and `Host`, so certificates are still verified for the hostname. A working entry is remembered for the current process.\n\nThese candidates apply only to host-side requests. The browser still resolves GitHub through the system DNS. If the authorization page will not load, use a network or browser that can reach GitHub. **Troubleshoot** on the card shows whether the authorization host is reachable and whether the host handed the page to the system browser.\n\nTo re-measure candidates, see [Development and verification](#development-and-verification).\n\n## Development and verification\n\nThe plugin has two halves:\n\n- `lib/index.js` and the rest of `lib/*` form the host half, using Node built-ins and the DSH `credentials`, `webServer`, and `commands` services.\n- `lib/client.js` is the browser half. It uses the DSH module loader and the `plugins.bundle.config` slot (key: the package name `dsh-github-connect`).\n\n```powershell\n# Offline tests (no network, no personal credentials)\nnode --test --test-isolation=none test/apply.test.mjs test/client.test.mjs `\n  test/config.test.mjs test/connection.test.mjs test/e2e.test.mjs `\n  test/log.test.mjs test/oauth.test.mjs test/opener.test.mjs test/routes.test.mjs\n\n# After editing the README, sync the Chinese and English text into the in-page guide\nnode tools/embed-readme.mjs\n\n# Confirm the README and the in-page copy match\nnode tools/embed-readme.mjs --check\n\n# Pre-publish check, including the test-fixture allowlist and environment rules\nnode tools/check-privacy.mjs\n```\n\nNetwork probes (they make real requests; run only when diagnosing a network):\n\n- `node tools/probe-device-code.mjs`: measure the device-code entries;\n- `node tools/probe-doh.mjs`: inspect DoH answers and returned addresses;\n- `node tools/probe-api-verify.mjs`: measure the GitHub API host entries.\n\nThe publish script is `tools/publish.mjs`. It runs the privacy check, uploads through the GitHub API, and reconciles every remote file. It does not need local `git`. It reads `GITHUB_TOKEN` from the environment or the same reference in the DSH credential store.\n\n## License\n\n[MIT](LICENSE)\n"};
		/* README_EMBED_END */

		/** 预取码剩余不足这么多秒就当没有（避免点下去拿到一个刚要过期的码）。 */
		const ARMED_FRESH_MS = 60_000;
		/** 日志面板一次读多少条。 */
		const LOG_LIMIT = 30;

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
			opening: "正在打开授权页…",
			refreshing: "刷新中…",
			refresh: "刷新状态",
			copyCode: "复制用户码",
			copied: "已复制",
			copyLink: "复制授权链接",
			openPage: "打开授权页",
			openAgain: "再打开一次",
			userCodeLabel: "用户码",
			codeHint: "授权页由 DSH 调起系统默认浏览器打开；输入框为空就按 Ctrl+V。",
			expiresAt: "剩余",
			identityLabel: "身份",
			scopesLabel: "权限",
			refLabel: "凭据引用",
			flowLabel: "授权流程",
			flowDevice: "设备授权",
			flowCallback: "本地回调（零输入）",
			cancel: "取消",
			noToken: "还没有令牌。点「连接 GitHub」，DSH 会用系统默认浏览器打开 GitHub 授权页。",
			errorPrefix: "出错了：",
			revokeHint: "要彻底撤销，去 GitHub 的 Applications 设置里删除授权。",
			guideTitle: "使用方式",
			stepConnect: "点「连接 GitHub」——DSH 调起系统默认浏览器打开 GitHub 授权页（用户码已带在地址里）。",
			stepAuthorize: "在授权页确认代码、点 Authorize（没看到页面就用下面的「打开授权页」）。",
			stepDone: "回到这里，状态会自动变成「已连接 · 账号」，令牌已写入 DSH 凭据库。",
			stepWaitingOpen: "授权页已经打开：确认页面上的代码后点 Authorize。",
			stepWaitingFallback: "没看到页面？点下面的「打开授权页」，或把「授权链接」粘到浏览器。",
			stepWaitingDone: "授权成功后这里会自动变成「已连接」，不需要手动刷新。",
			guideConnected: "令牌已写入 DSH 凭据库，其他插件与工具通过凭据服务读取；本插件只负责授权与状态。",
			commandHint: "没有卡片的客户端可以用命令：/github-connect、/github-status、/github-disconnect。",
			readyHint: "已预取授权码，点「连接」立刻打开授权页。",
			arming: "正在预取授权码…",
			armFailed: "预取授权码失败，点「连接」时会再试一次：",
			openOkHost: "已交给系统默认浏览器打开授权页。",
			openOkWindow: "已让浏览器打开授权页。",
			openFailed: "没能自动打开授权页：",
			openFallback: "请点「再打开一次」打开授权页。",
			openUnknown: "已请求打开授权页；如果没看到窗口，请点下面的链接。",
			legacyHost: "宿主还是旧版本：请重启 DSH 客户端，之后「点连接即打开」才会生效。",
			networkLabel: "授权页主机",
			networkOk: "可达",
			networkFail: "不可达",
			networkUnknown: "未检测",
			networkChecking: "检测中…",
			logTitle: "连接日志",
			logEmpty: "还没有记录。点一次「连接」，这里会出现每一步的结果。",
			logFile: "日志文件",
			logRefresh: "刷新日志",
			logCopyPath: "复制日志路径",
			logCopy: "复制日志",
			logUnavailable: "这一版宿主还没有连接日志（重启客户端后可用）。",
			attemptLabel: "本次尝试",
			lastAttempt: "上次尝试",
			openMethodHost: "系统浏览器",
			openMethodWindow: "window.open",
			detailToggle: "看细节",
			readme: "使用说明",
			readmeTitle: "使用说明",
			readmeLang: "zh",
			close: "关闭",
			copy: "复制",
			footnotes: "脚注",
			connectTitle: "连接 GitHub 账号",
			connectNote: "将打开浏览器完成授权，令牌只保存在本机。",
			waitingTitle: "在浏览器中完成授权",
			waitingNote: "请在 GitHub 页面输入下面的代码，并确认授权。",
			callbackNote: "请在已打开的 GitHub 页面确认授权。",
			connectedTitle: "GitHub 已连接",
			connectedNote: "令牌已保存在本机，其他插件现在可以使用它。",
			openSuccess: "已打开 GitHub 授权页。确认后，这里会自动更新。",
			diagnostics: "排查问题",
			accountUnknown: "GitHub 账号",
			checking: "检查中",
			checkingTitle: "正在检查连接…",
			checkingNote: "正在读取 GitHub 连接状态。",
			loadFailed: "读取失败",
			loadFailedTitle: "无法读取连接状态",
			loadFailedNote: "请重试。",
			retry: "重试",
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
			opening: "Opening the authorization page…",
			refreshing: "Refreshing…",
			refresh: "Refresh",
			copyCode: "Copy code",
			copied: "Copied",
			copyLink: "Copy link",
			openPage: "Open authorization page",
			openAgain: "Open again",
			userCodeLabel: "User code",
			codeHint: "DSH opens the authorization page in your default browser; press Ctrl+V if the field is empty.",
			expiresAt: "Left",
			identityLabel: "Account",
			scopesLabel: "Scopes",
			refLabel: "Credential ref",
			flowLabel: "Flow",
			flowDevice: "Device",
			flowCallback: "Local callback (no typing)",
			cancel: "Cancel",
			noToken: "No token yet. Click “Connect GitHub” and DSH opens GitHub's authorization page in your default browser.",
			errorPrefix: "Error: ",
			revokeHint: "To revoke it completely, delete the authorization in GitHub's Applications settings.",
			guideTitle: "How to use",
			stepConnect: "Click “Connect GitHub” — DSH opens GitHub's authorization page in your default browser (the user code is already in the URL).",
			stepAuthorize: "Confirm the code on that page and click Authorize (if no page appeared, use “Open authorization page” below).",
			stepDone: "Come back here: the status turns “Connected · account” and the token is in the DSH credential store.",
			stepWaitingOpen: "The authorization page is open: confirm the code there and click Authorize.",
			stepWaitingFallback: "No page? Click “Open authorization page” below, or paste the authorization link into your browser.",
			stepWaitingDone: "Once authorized, this turns “Connected” by itself — no manual refresh needed.",
			guideConnected: "The token lives in the DSH credential store; other plugins and tools read it through the credential service. This plugin only handles authorization and status.",
			commandHint: "Without a card, use the commands: /github-connect, /github-status, /github-disconnect.",
			readyHint: "A device code is ready: clicking “Connect” opens the page immediately.",
			arming: "Pre-fetching a device code…",
			armFailed: "Could not pre-fetch a device code; clicking “Connect” retries:",
			openOkHost: "Handed the authorization page to your default browser.",
			openOkWindow: "Asked the browser to open the authorization page.",
			openFailed: "Could not open the authorization page automatically: ",
			openFallback: "Click “Open again” to open the authorization page.",
			openUnknown: "Opening requested; if no window appeared, use the link below.",
			legacyHost: "The host is an older build: restart DSH so one-click opening takes effect.",
			networkLabel: "Authorization host",
			networkOk: "reachable",
			networkFail: "unreachable",
			networkUnknown: "not checked",
			networkChecking: "checking…",
			logTitle: "Connection log",
			logEmpty: "Nothing yet. Click “Connect” once and every step shows up here.",
			logFile: "Log file",
			logRefresh: "Refresh log",
			logCopyPath: "Copy log path",
			logCopy: "Copy log",
			logUnavailable: "This host build has no connection log yet (available after restarting DSH).",
			attemptLabel: "This attempt",
			lastAttempt: "Last attempt",
			openMethodHost: "system browser",
			openMethodWindow: "window.open",
			detailToggle: "details",
			readme: "Guide",
			readmeTitle: "GitHub connection guide",
			readmeLang: "en",
			close: "Close",
			copy: "Copy",
			footnotes: "Footnotes",
			connectTitle: "Connect your GitHub account",
			connectNote: "Authorization opens in your browser. The token stays on this device.",
			waitingTitle: "Finish in your browser",
			waitingNote: "Enter the one-time code on GitHub and confirm access.",
			callbackNote: "Finish confirming access in the GitHub page that opened.",
			connectedTitle: "GitHub connected",
			connectedNote: "Your GitHub credential is ready for other plugins.",
			openSuccess: "The authorization page is open. This status updates after you confirm.",
			diagnostics: "Troubleshoot",
			accountUnknown: "GitHub account",
			checking: "Checking",
			checkingTitle: "Checking connection…",
			checkingNote: "Reading the GitHub connection status.",
			loadFailed: "Load failed",
			loadFailedTitle: "Couldn’t read the connection status",
			loadFailedNote: "Try again.",
			retry: "Retry",
		};

		/**
		 * 调 host 端点；非 2xx 或 ok:false 都当失败。
		 * @param path - 端点路径（不含前缀）
		 * @param method - GET / POST
		 * @param body - 可选 JSON 请求体
		 */
		async function request(path, method = "GET", body) {
			const response = await fetch(`${ENDPOINT}${path}`, {
				method,
				headers: body === undefined ? HEADERS : { ...HEADERS, "content-type": "application/json" },
				credentials: "same-origin",
				cache: "no-store",
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

		/** 本地时间 HH:MM:SS（日志行用；不同浏览器 locale 不影响格式）。 */
		function clockOf(ms) {
			if (!Number.isFinite(ms)) return "--:--:--";
			const date = new Date(ms);
			const pad = (value) => String(value).padStart(2, "0");
			return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
		}

		/** 现在是否处在用户手势里（能决定 window.open 会不会被拦）。 */
		function inUserGesture() {
			try {
				return navigator.userActivation?.isActive === true;
			} catch {
				return false;
			}
		}

		/**
		 * 是否跑在 DSH 桌面壳里（页面 origin 是 `dsh-app://app`）。
		 *
		 * 这个判断决定「window.open 返回 null」的含义：在桌面壳里，壳会把主窗口的
		 * `window.open` 转成 `shell.openExternal`（真的打开系统浏览器）然后一律
		 * `{action:'deny'}`，所以**返回 null 不等于被拦**；在普通浏览器里返回 null
		 * 才是被弹窗拦截。
		 */
		function inDesktopShell() {
			try {
				return location.protocol === "dsh-app:";
			} catch {
				return false;
			}
		}

		/**
		 * 插件的全部样式。只用 DSH 主题 token，浅色 / 深色 / 高对比主题会一起切换；
		 * 通过一个 <style> 注入到 document.head（客户端半边是单文件经典脚本，不能 import CSS）。
		 */
		const UI_CSS = `
.dsh-gc-panel {
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 20px 24px 12px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.dsh-gc-head { display:flex; align-items:flex-start; gap:12px; min-width:0; }
.dsh-gc-emblem { display:inline-flex; flex:none; align-items:center; justify-content:center; width:36px; height:36px; border-radius:var(--dsw-radius-lg); border:0.5px solid var(--dsw-alias-border-l3); background:var(--dsw-alias-bg-module-platform); color:var(--dsw-alias-label-secondary); }
.dsh-gc-panel[data-state='connected'] .dsh-gc-emblem { border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color:var(--dsw-alias-state-success-primary); }
.dsh-gc-panel[data-state='waiting'] .dsh-gc-emblem { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color:var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-gc-panel[data-state='error'] .dsh-gc-emblem { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color:var(--dsw-alias-state-error-primary); }
.dsh-gc-heading { display:flex; flex-direction:column; gap:3px; min-width:0; flex:1; }
.dsh-gc-title-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0; }
.dsh-gc-title { margin:0; font-size:16px; line-height:24px; font-weight:500; color:var(--dsw-alias-label-primary); }
.dsh-gc-status { display:inline-flex; align-items:center; gap:5px; padding:1px 8px; border-radius:999px; background:var(--dsw-alias-bg-module-platform); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; white-space:nowrap; }
.dsh-gc-dot { display:inline-block; flex:none; width:6px; height:6px; border-radius:999px; background:currentColor; }
.dsh-gc-status[data-state='connected'] { color:var(--dsw-alias-state-success-secondary); background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.dsh-gc-status[data-state='waiting'] { color:var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); background:var(--dsw-alias-state-warn-tertiary); }
.dsh-gc-status[data-state='error'] { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.dsh-gc-note { margin:0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-gc-body { display:flex; flex-direction:column; gap:12px; min-width:0; }
.dsh-gc-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-gc-foot { display:flex; align-items:center; flex-wrap:wrap; gap:4px; min-height:28px; border-top:0.5px solid var(--dsw-alias-border-l2); padding-top:8px; }
.dsh-gc-spacer { flex:1 1 auto; }
.dsh-gc-alert { display:flex; align-items:flex-start; gap:8px; box-sizing:border-box; padding:10px 12px; border-radius:var(--dsw-radius-md); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color:var(--dsw-alias-state-error-primary); font-size:13px; line-height:20px; overflow-wrap:anywhere; }
.dsh-gc-alert-mark { flex:none; font-weight:600; font-size:12px; line-height:20px; }
.dsh-gc-skeleton { display:flex; flex-direction:column; gap:10px; }
.dsh-gc-skeleton-bar { display:block; border-radius:var(--dsw-radius-sm); background:var(--dsw-alias-bg-skeleton); animation:dsh-gc-skeleton-pulse 1.8s ease-in-out infinite; }
.dsh-gc-skeleton-button { width:132px; height:28px; }
.dsh-gc-skeleton-line { width:min(280px, 70%); height:12px; }
@keyframes dsh-gc-skeleton-pulse { 0%, 100% { opacity:1; } 50% { opacity:0.55; } }
.dsh-gc-success { margin:0; color:var(--dsw-alias-state-success-secondary); font-size:12.5px; line-height:18px; }
.dsh-gc-code-card { display:flex; flex-direction:column; gap:8px; min-width:0; box-sizing:border-box; padding:14px 16px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-module-platform); }
.dsh-gc-code-head { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:4px 12px; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; }
.dsh-gc-code-row { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; min-width:0; }
.dsh-gc-code { font-family:var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace); font-weight:500; line-height:1.25; letter-spacing:0.08em; overflow-wrap:anywhere; }
.dsh-gc-account { display:flex; align-items:center; gap:10px; min-width:0; padding:10px 12px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-module-platform); }
.dsh-gc-avatar { display:inline-flex; flex:none; align-items:center; justify-content:center; width:32px; height:32px; border-radius:50%; border:0.5px solid var(--dsw-alias-border-l3); background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:600; }
.dsh-gc-account-main { display:flex; flex-direction:column; gap:1px; min-width:0; }
.dsh-gc-account-name { font-size:14px; line-height:20px; font-weight:500; overflow-wrap:anywhere; }
.dsh-gc-account-meta { font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-gc-panel .dsh-gc-danger { --dsh-button-outline-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); color:var(--dsw-alias-state-error-primary); }
.dsh-gc-diag { border-top:0.5px solid var(--dsw-alias-border-l2); padding-top:10px; }
.dsh-gc-diag > summary { display:flex; align-items:center; gap:5px; width:max-content; max-width:100%; padding:2px 0; list-style:none; cursor:pointer; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:20px; user-select:none; }
.dsh-gc-diag > summary::-webkit-details-marker { display:none; }
.dsh-gc-diag > summary:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; border-radius:4px; }
@media (hover:hover) { .dsh-gc-diag > summary:hover { color:var(--dsw-alias-label-primary); } }
.dsh-gc-chevron { flex:none; transition:transform 150ms ease; }
.dsh-gc-diag[open] .dsh-gc-chevron { transform:rotate(90deg); }
.dsh-gc-diag-body { display:flex; flex-direction:column; gap:16px; padding-top:12px; min-width:0; }
.dsh-gc-diag-block { display:flex; flex-direction:column; gap:8px; min-width:0; }
.dsh-gc-diag-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; }
.dsh-gc-diag-title { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; font-weight:500; }
.dsh-gc-diag-text { margin:0; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; overflow-wrap:anywhere; }
.dsh-gc-warn { color:var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-gc-logbox { display:flex; flex-direction:column; gap:4px; max-height:220px; overflow-y:auto; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-module-platform); }
.dsh-gc-logline { display:flex; align-items:baseline; gap:6px; min-width:0; font-size:11.5px; line-height:18px; }
.dsh-gc-logtime { flex:none; color:var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
.dsh-gc-logmark { flex:none; color:var(--dsw-alias-label-tertiary); }
.dsh-gc-logmsg { min-width:0; overflow-wrap:anywhere; color:var(--dsw-alias-label-secondary); }
.dsh-gc-mono { font-family:var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace); font-size:11.5px; line-height:17px; overflow-wrap:anywhere; }
.dsh-gc-summary { display:inline-flex; align-items:center; gap:6px; }
.dsh-gc-summary[data-state='connected'] .dsh-gc-dot { color:var(--dsw-alias-state-success-primary); }
.dsh-gc-summary[data-state='waiting'] .dsh-gc-dot { color:var(--dsw-alias-state-warn-primary); }
.dsh-gc-summary[data-state='idle'] .dsh-gc-dot { color:var(--dsw-alias-label-tertiary); }
div[role='dialog'].dsh-gc-readme-dialog { width:min(760px, 100%); max-height:100%; gap:16px; }
.dsh-gc-readme-content { flex:1 1 auto; min-height:0; overflow-y:auto; }
.dsh-gc-readme { min-width:0; overflow-wrap:anywhere; }
.dsh-gc-readme > :first-child { margin-top:0; }
@media (max-width: 520px) {
  .dsh-gc-panel { padding:16px 16px 10px; gap:14px; }
  .dsh-gc-emblem { width:32px; height:32px; }
  .dsh-gc-code-card { padding:12px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-gc-skeleton-bar { animation:none; }
  .dsh-gc-chevron { transition:none; }
}
`;

		const STYLE_ID = "dsh-github-connect-ui";

		/** 把一份样式放进文档；同 id 的旧样式会被原地更新，HMR 后不会叠出多份。 */
		function ensureUiStyles() {
			if (typeof document === "undefined" || !document.head || typeof document.createElement !== "function") return;
			let style = document.getElementById?.(STYLE_ID);
			if (!style) {
				style = document.createElement("style");
				style.id = STYLE_ID;
				style.setAttribute("data-dsh-github-connect", "ui");
				document.head.appendChild(style);
			}
			style.textContent = UI_CSS;
		}

		/**
		 * Mount the card.
		 * @param ctx - the browser plugin context.
		 */
		function apply(ctx) {
			ensureUiStyles();
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-github-connect: dictionaries");

			/** 状态 + 动作，全部走 host 端点。 */
			function useConnection() {
				const [snapshot, setSnapshot] = useState(undefined);
				const [error, setError] = useState(undefined);
				const [busy, setBusy] = useState(undefined);
				const [copied, setCopied] = useState(undefined);
				/** 预取的设备码（点连接时用它同步打开页面）。 */
				const [armed, setArmed] = useState(undefined);
				const [armError, setArmError] = useState(undefined);
				const [arming, setArming] = useState(false);
				/** 最近一次「打开授权页」的结果，给用户一个明确的说法。 */
				const [lastOpen, setLastOpen] = useState(undefined);
				/** host 能力：没有时（旧宿主）退回旧的打开方式并明确提示。 */
				const [support, setSupport] = useState({ arm: false, hostOpen: false, log: false });
				const [logEntries, setLogEntries] = useState([]);
				const [logMeta, setLogMeta] = useState(undefined);
				const [logError, setLogError] = useState(undefined);
				/** 只在「等待授权」期间轮询：空闲时一次请求都不发。 */
				const [watching, setWatching] = useState(false);
				const copiedTimer = useRef(undefined);
				/** 预取只做一次（summary 与 page 双实例时也只有 page 会走到这里）。 */
				const armOnce = useRef(false);

				const accept = useCallback((payload, previous) => {
					const status = payload.status;
					setSnapshot({ status, config: payload.config ?? previous?.config });
					setArmed(status?.armed);
					setWatching(status?.pending !== undefined);
					if (Array.isArray(payload.capabilities)) {
						const caps = payload.capabilities;
						setSupport({
							arm: caps.includes("arm-prestage"),
							hostOpen: caps.includes("host-open"),
							log: caps.includes("connect-log"),
						});
					}
				}, []);

				/** 当前进行中的授权（点击时要用它的授权地址）。 */
				const pending = snapshot?.status?.pending;

				const load = useCallback(async () => {
					try {
						accept(await request("/status"));
						setError(undefined);
					} catch (caught) {
						setError(caught.message);
					}
				}, [accept]);

				/** 读最近日志（失败不弹错：日志读不到不该挡住连接）。 */
				const loadLog = useCallback(async () => {
					try {
						const payload = await request(`/log?limit=${LOG_LIMIT}`);
						setLogEntries(Array.isArray(payload.entries) ? payload.entries : []);
						setLogMeta(payload.meta);
						setLogError(undefined);
					} catch (caught) {
						setLogError(caught.message);
					}
				}, []);

				useEffect(() => {
					void load();
					void loadLog();
				}, [load, loadLog]);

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
							void loadLog();
						}
					},
					[accept, load, loadLog],
				);

				/**
				 * 打开授权页。
				 *
				 * 顺序是刻意的：
				 *  1. **点击手势 + 旧宿主（没有 `/open`）**：同步 `window.open`。桌面壳会把它
				 *     转成系统浏览器，普通浏览器会开新标签；因为发生在点击的同一个任务里，
				 *     不会被弹窗拦截。这是 0.1.2 客户端对 0.1.0/0.1.1 宿主的兼容路径 ——
				 *     宿主不重启也能「点一下就看到页面」。
				 *  2. 新宿主优先 `/open`（宿主调系统浏览器）——不依赖手势、能确认打开结果、
				 *     还能在日志里留下 `open.host`。
				 *  3. 宿主打开失败也退回 `window.open`（此时可能已离开手势），并把结果如实
				 *     报出来；页面上一直留着一个「打开授权页」的普通链接。
				 *
				 * @param {{ authorizeUrl: string, userCode?: string, attempt?: string }} target
				 * @param {{ hostOnly?: boolean, gesture?: boolean, url?: string }} [options]
				 *   gesture = 这次调用发生在点击的同一个任务里；url = 覆盖要打开的地址
				 */
				const openPage = useCallback(
					async (target, { hostOnly = false, gesture = false, url: overrideUrl } = {}) => {
						const url = overrideUrl ?? target?.authorizeUrl;
						if (typeof url !== "string" || url === "") {
							setLastOpen({ ok: false, error: t("openFailed") + "没有授权地址", at: Date.now() });
							return { ok: false };
						}
						const startedAt = Date.now();
						let result = { ok: false, method: undefined, error: undefined };

						if (gesture === true && support.hostOpen !== true) {
							// 手势里的同步打开：桌面壳 → shell.openExternal；普通浏览器 → 新标签。
							let popup;
							try {
								popup = window.open(url, "_blank");
							} catch (caught) {
								popup = undefined;
								result = { ok: false, method: "window", error: caught?.message ?? String(caught) };
							}
							if (result.ok !== true && result.error === undefined) {
								// 桌面壳里返回 null 是正常的（壳已经转给系统浏览器了）。
								const blocked = popup === null && inDesktopShell() !== true;
								result = blocked
									? { ok: false, method: "window", error: "浏览器拦截了弹窗（window.open 返回 null）" }
									: { ok: true, method: inDesktopShell() === true ? "shell" : "window" };
							}
							setLastOpen({ ...result, at: Date.now() });
							void request("/event", "POST", {
								event: "open.client",
								ok: result.ok === true,
								detail: result.ok === true ? undefined : result.error ?? "打开失败",
								url,
								method: result.method,
								ms: Date.now() - startedAt,
								userActivation: inUserGesture(),
								attempt: target?.attempt,
							}).catch(() => undefined);
							return result;
						}

						if (support.hostOpen === true) {
							try {
								const payload = await request("/open", "POST", { url, source: "click" });
								result = { ok: payload.opened === true, method: payload.method ?? "host", error: payload.error };
							} catch (caught) {
								result = { ok: false, method: "host", error: caught.message };
							}
						}

						if (result.ok !== true && hostOnly !== true) {
							// 旧宿主 / 宿主打开失败：最后一招是浏览器自己开。
							// 这一招可能被弹窗拦截：`window.open` 被拦时返回 null —— 必须如实
							// 说失败，否则用户会以为打开了、干等一个不存在的页面。
							try {
								const opened = window.open(url, "_blank");
								result =
									opened === null || opened === undefined
										? { ok: false, method: "window", error: "浏览器拦截了弹窗（window.open 返回 null）" }
										: { ok: true, method: "window", error: undefined, degraded: true };
							} catch (caught) {
								result = { ok: false, method: "window", error: caught?.message ?? String(caught) };
							}
						}

						setLastOpen({ ...result, at: Date.now() });
						// 如实上报「我这一侧做了什么」——宿主日志里就能和它的动作对上。
						void request("/event", "POST", {
							event: "open.client",
							ok: result.ok === true,
							detail: result.ok === true ? undefined : result.error ?? "打开失败",
							url,
							method: result.method,
							ms: Date.now() - startedAt,
							userActivation: inUserGesture(),
							attempt: target?.attempt,
						}).catch(() => undefined);
						return result;
					},
					[support.hostOpen, t],
				);

				/** 预取设备码：卡片一打开就做，于是点连接时授权 URL 已经在手里。 */
				const arm = useCallback(async () => {
					if (support.arm !== true) return;
					setArming(true);
					try {
						const payload = await request("/arm", "POST");
						setArmed(payload.armed);
						setArmError(undefined);
					} catch (caught) {
						setArmError(caught.message);
					} finally {
						setArming(false);
					}
				}, [support.arm]);

				/**
				 * 点「连接 GitHub」：拿到授权地址 → 打开 → 认领预取码开始等授权。
				 * 有预取码时只会打开一次页面；没有时先申请设备码再打开。
				 */
				const connect = useCallback(async () => {
					setBusy(t("opening"));
					setError(undefined);
					setLastOpen(undefined);
					try {
						// 有预取码且没过期就先打开页面：这一步要最先做，用户才不会等。
						const fresh = armed !== undefined && Number.isFinite(armed.expiresAt) && armed.expiresAt - Date.now() > ARMED_FRESH_MS;
						const config = snapshot?.config;
						const verificationUrl =
							typeof config?.githubHost === "string" && config.githubHost !== ""
								? `${config.githubProtocol === "http" ? "http" : "https"}://${config.githubHost}${config.githubPort ? `:${config.githubPort}` : ""}/login/device`
								: "https://github.com/login/device";
						const knownUrl = (fresh === true ? armed?.authorizeUrl : undefined) ?? pending?.authorizeUrl;
						// 旧宿主（0.1.0/0.1.1）没有 /open，只能在点击的手势里同步 window.open。
						const legacyGesture = support.hostOpen !== true;
						let target = fresh === true ? armed : undefined;

						void request("/event", "POST", { event: "click", ok: true, attempt: target?.attempt }).catch(() => undefined);

						if (legacyGesture === true) {
							// 有已知地址就带码打开；还没有码就先打开设备页，码拿到后自动进剪贴板。
							void openPage(undefined, { gesture: true, url: knownUrl ?? verificationUrl });
						} else if (target !== undefined) {
							void openPage(target);
						}

						if (fresh !== true) {
							const alreadyWaiting = legacyGesture === true && pending !== undefined && knownUrl !== undefined;
							if (alreadyWaiting === true) {
								// 页面已经开过、宿主本来就在等授权：只把状态拉回真实值。
								await load();
							} else {
								const started = await request("/start", "POST");
								if (started.pending === undefined || started.pending === null) throw new Error(started.error ?? "没有拿到授权地址");
								target = started.pending;
								// /start 的返回体就是权威状态，不要再打一次 /status 把它盖回去。
								accept({ status: { ...(started.status ?? {}), pending: started.pending }, config: started.config });
								// 旧宿主刚才已经同步开过一次页面，别再开第二个。
								if (legacyGesture !== true) await openPage(target);
							}
						}

						if (support.arm === true && fresh === true) {
							// 页面已经打开，接着把预取码认领成「进行中的授权」，开始轮询。
							// 认领失败（码过期/被替换）时要把状态拉回真实值，否则卡片会一直
							// 拿着一个已经作废的码提示「已预取」。
							try {
								const claimed = await request("/claim", "POST", { attempt: armed.attempt });
								if (claimed.status !== undefined) accept(claimed);
							} catch (caught) {
								await load();
								throw caught;
							}
						}
						setError(undefined);
					} catch (caught) {
						setError(caught.message);
					} finally {
						setBusy(undefined);
						void loadLog();
					}
				}, [accept, armed, load, loadLog, openPage, snapshot, support.arm, support.hostOpen, t]);

				return {
					snapshot,
					error,
					busy,
					copied,
					setCopied: flash,
					armed,
					armError,
					arming,
					arm,
					armedTried: armOnce,
					lastOpen,
					support,
					connect,
					openPage,
					logEntries,
					logMeta,
					logError,
					loadLog,
					logLoaded: true,
					load,
					act,
				};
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
			 * 同一次授权只自动复制一次用户码。
			 *
			 * 用模块作用域而不是 useRef：插件详情页会**同时**挂载 summary 与 page 两个
			 * Card 实例（插件页的 list 槽两个 outlet 各渲染一份），各自记一份就会在一次
			 * 授权里写两次剪贴板。
			 */
			let autoCopiedFor;

			function Card(props) {
				const connection = useConnection();
				const status = connection.snapshot?.status;
				const config = connection.snapshot?.config;
				const pending = status?.pending;
				const connected = status?.connected === true;
				const remaining = useRemaining(pending?.expiresAt);
				const t2 = t;
				const [readmeOpen, setReadmeOpen] = useState(false);

				// 拿到用户码就复制一次（授权页的输入框为空时直接 Ctrl+V）。
				useEffect(() => {
					const code = pending?.userCode;
					if (typeof code !== "string" || code === "") return;
					if (autoCopiedFor === code) return;
					autoCopiedFor = code;
					void copyText(code).then((done) => {
						if (done === true) connection.setCopied(t2("copied"));
					});
				}, [pending?.userCode]);

				// 一进这一页就预取设备码（只一次）：点连接时授权 URL 已在手里。
				useEffect(() => {
					if (props?.view !== "page") return;
					if (connection.support.arm !== true) return;
					if (connected === true || pending !== undefined) return;
					if (connection.armedTried.current) return;
					connection.armedTried.current = true;
					void connection.arm();
				}, [props?.view, connection.support.arm, connected, pending, connection.arm, connection.armedTried]);

				const copy = async (text, label) => {
					const done = await copyText(text);
					connection.setCopied(done ? label : undefined);
					setTimeout(() => connection.setCopied(undefined), 2000);
				};

				// 插件页列表里的一行：只报状态。
				if (props?.view === "summary") {
					const viewState = connected ? "connected" : pending !== undefined ? "waiting" : "idle";
					const text = connected
						? `${t2("connected")}${status?.login === undefined ? "" : ` · ${status.login}`}`
						: pending !== undefined
							? `${t2("waiting")} · ${pending.userCode || t2("flowCallback")}`
							: t2("disconnected");
					return h("span", { className: "dsh-gc-summary", "data-state": viewState }, [
						h("span", { key: "dot", className: "dsh-gc-dot", "aria-hidden": "true" }),
						h("span", { key: "text" }, text),
					]);
				}

				const button = (label, onClick, options = {}) =>
					h(
						primitives.Button,
						{
							key: options.key ?? label,
							variant: options.variant ?? "outline",
							size: "sm",
							disabled: options.disabled === true,
							className: options.className,
							onClick,
							...(options.haspopup === undefined ? {} : { "aria-haspopup": options.haspopup }),
							...(options.expanded === undefined ? {} : { "aria-expanded": options.expanded }),
						},
						label,
					);

				const loaded = connection.snapshot !== undefined;
				const loading = !loaded && connection.error === undefined;
				const unavailable = !loaded && connection.error !== undefined;
				const panelState = loading
					? "loading"
					: unavailable
						? "error"
						: connected
							? "connected"
							: pending !== undefined
								? "waiting"
								: "idle";
				const statusLabel = loading
					? t2("checking")
					: unavailable
						? t2("loadFailed")
						: connected
							? t2("connected")
							: pending !== undefined
								? t2("waiting")
								: t2("disconnected");
				const title = loading
					? t2("checkingTitle")
					: unavailable
						? t2("loadFailedTitle")
						: connected
							? t2("connectedTitle")
							: pending !== undefined
								? t2("waitingTitle")
								: t2("connectTitle");
				const note = loading
					? t2("checkingNote")
					: unavailable
						? t2("loadFailedNote")
						: connected
							? t2("connectedNote")
							: pending !== undefined
								? pending.userCode
									? t2("waitingNote")
									: t2("callbackNote")
								: t2("connectNote");
				const glyph =
					panelState === "connected"
						? [
								h("circle", { key: "c", cx: "12", cy: "12", r: "8.5" }),
								h("path", { key: "p", d: "m8.5 12.2 2.4 2.4 4.7-5" }),
							]
						: panelState === "waiting"
							? [
									h("circle", { key: "c", cx: "12", cy: "12", r: "8.5" }),
									h("path", { key: "p", d: "M12 7.5v5l3 1.8" }),
								]
							: panelState === "error"
								? [
										h("circle", { key: "c", cx: "12", cy: "12", r: "8.5" }),
										h("path", { key: "p", d: "M12 7.8v5" }),
										h("circle", { key: "d", cx: "12", cy: "15.6", r: "0.8", fill: "currentColor", stroke: "none" }),
									]
							: [
									h("path", { key: "a", d: "M10.5 13.5a4.5 4.5 0 0 0 6.36.18l2.1-2.1a4.5 4.5 0 0 0-6.36-6.36l-1.25 1.25" }),
									h("path", { key: "b", d: "M13.5 10.5a4.5 4.5 0 0 0-6.36-.18l-2.1 2.1a4.5 4.5 0 0 0 6.36 6.36l1.25-1.25" }),
								];

				const lines = [];
				lines.push(
					h("header", { key: "head", className: "dsh-gc-head" }, [
						h(
							"span",
							{ key: "emblem", className: "dsh-gc-emblem", "aria-hidden": "true" },
							h(
								"svg",
								{
									viewBox: "0 0 24 24",
									width: 20,
									height: 20,
									fill: "none",
									stroke: "currentColor",
									strokeWidth: 1.7,
									strokeLinecap: "round",
									strokeLinejoin: "round",
								},
								glyph,
							),
						),
						h("div", { key: "heading", className: "dsh-gc-heading" }, [
							h("div", { key: "titleRow", className: "dsh-gc-title-row" }, [
								h("h4", { key: "title", className: "dsh-gc-title" }, title),
								h(
									"span",
									{
										key: "state",
										className: "dsh-gc-status",
										"data-state": panelState,
										role: "status",
										"aria-live": "polite",
									},
									[
										h("span", { key: "dot", className: "dsh-gc-dot", "aria-hidden": "true" }),
										statusLabel,
									],
								),
							]),
							h("p", { key: "note", className: "dsh-gc-note" }, note),
						]),
					]),
				);

				if (connection.error !== undefined) {
					lines.push(
						h("div", { key: "error", className: "dsh-gc-alert", role: "alert" }, [
							h("span", { key: "mark", className: "dsh-gc-alert-mark", "aria-hidden": "true" }, "!"),
							h("span", { key: "text" }, `${t2("errorPrefix")}${connection.error}`),
						]),
					);
				}
				if (status?.error !== undefined) {
					lines.push(
						h("div", { key: "statusError", className: "dsh-gc-alert", role: "alert" }, [
							h("span", { key: "mark", className: "dsh-gc-alert-mark", "aria-hidden": "true" }, "!"),
							h("span", { key: "text" }, status.error),
						]),
					);
				}

				if (loading) {
					lines.push(
						h("div", { key: "body", className: "dsh-gc-body", "aria-hidden": "true" }, [
							h("div", { key: "skeleton", className: "dsh-gc-skeleton" }, [
								h("span", { key: "bar1", className: "dsh-gc-skeleton-bar dsh-gc-skeleton-button" }),
								h("span", { key: "bar2", className: "dsh-gc-skeleton-bar dsh-gc-skeleton-line" }),
							]),
						]),
					);
				} else if (unavailable) {
					lines.push(
						h("div", { key: "body", className: "dsh-gc-body" }, [
							h("div", { key: "actions", className: "dsh-gc-actions" }, [
								button(t2("retry"), () => void connection.load(), {
									disabled: connection.busy !== undefined,
									variant: "primary",
								}),
							]),
						]),
					);
				} else if (connected) {
					const login = status.login ?? t2("accountUnknown");
					const initial = status.login === undefined ? "G" : Array.from(String(status.login))[0].toUpperCase();
					const meta = [
						status.scopes === undefined ? null : `${t2("scopesLabel")}：${status.scopes}`,
						config?.refName === undefined ? null : `${t2("refLabel")}：${config.refName}`,
					]
						.filter((part) => part !== null)
						.join(" · ");
					lines.push(
						h("div", { key: "body", className: "dsh-gc-body" }, [
							h("div", { key: "account", className: "dsh-gc-account" }, [
								h("span", { key: "avatar", className: "dsh-gc-avatar", "aria-hidden": "true" }, initial),
								h("div", { key: "main", className: "dsh-gc-account-main" }, [
									h("div", { key: "name", className: "dsh-gc-account-name" }, login),
									meta === "" ? null : h("div", { key: "meta", className: "dsh-gc-account-meta" }, meta),
								]),
							]),
							h("div", { key: "actions", className: "dsh-gc-actions" }, [
								button(t2("reconnect"), () => void connection.connect(), {
									disabled: connection.busy !== undefined,
									variant: "outline",
								}),
								button(
									connection.busy === t2("disconnecting") ? t2("disconnecting") : t2("disconnect"),
									() => void connection.act("/disconnect", t2("disconnecting")),
									{ disabled: connection.busy !== undefined, className: "dsh-gc-danger" },
								),
							]),
						]),
					);
				} else if (pending !== undefined) {
					const code = pending.userCode;
					const left =
						remaining === undefined
							? null
							: `${t2("expiresAt")} ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
					const body = [];
					if (code) {
						body.push(
							h("div", { key: "codeCard", className: "dsh-gc-code-card" }, [
								h("div", { key: "codeHead", className: "dsh-gc-code-head" }, [
									h("span", { key: "label" }, t2("userCodeLabel")),
									left === null ? null : h("span", { key: "left" }, left),
								]),
								h("div", { key: "codeRow", className: "dsh-gc-code-row" }, [
									h(
										"code",
										{ key: "code", className: "dsh-gc-code", style: { fontSize: "22px", userSelect: "all" } },
										code,
									),
									button(connection.copied === t2("copied") ? t2("copied") : t2("copy"), () => void copy(code, t2("copied")), {}),
								]),
							]),
						);
					} else {
						body.push(
							h("div", { key: "callback", className: "dsh-gc-code-card" }, [
								h("div", { key: "codeHead", className: "dsh-gc-code-head" }, [
									h("span", { key: "label" }, t2("flowCallback")),
									left === null ? null : h("span", { key: "left" }, left),
								]),
							]),
						);
					}
					if (connection.lastOpen !== undefined) {
						const open = connection.lastOpen;
						if (open.ok === true) {
							body.push(
								h("p", { key: "openOk", className: "dsh-gc-success", role: "status" }, t2("openSuccess")),
							);
						} else {
							body.push(
								h("div", { key: "openFail", className: "dsh-gc-alert", role: "alert" }, [
									h("span", { key: "mark", className: "dsh-gc-alert-mark", "aria-hidden": "true" }, "!"),
									h("span", { key: "text" }, [
										`${t2("openFailed")}${open.error ?? ""} `,
										h("span", { key: "fallback" }, t2("openFallback")),
									]),
								]),
							);
						}
					}
					body.push(
						h("div", { key: "actions", className: "dsh-gc-actions" }, [
							button(t2("openAgain"), () => void connection.openPage(pending, { gesture: true }), {
								disabled: connection.busy !== undefined,
								variant: "primary",
							}),
							button(t2("cancel"), () => void connection.act("/cancel", t2("cancel")), {
								disabled: connection.busy !== undefined,
								variant: "ghost",
							}),
						]),
					);
					lines.push(h("div", { key: "body", className: "dsh-gc-body" }, body));
				} else {
					lines.push(
						h("div", { key: "body", className: "dsh-gc-body" }, [
							h("div", { key: "actions", className: "dsh-gc-actions" }, [
								button(connection.busy !== undefined ? connection.busy : t2("connect"), () => void connection.connect(), {
									disabled: connection.busy !== undefined,
									variant: "primary",
								}),
							]),
						]),
					);
				}

				lines.push(
					h("div", { key: "foot", className: "dsh-gc-foot" }, [
						button(t2("readme"), () => setReadmeOpen(true), {
							variant: "ghost",
							haspopup: "dialog",
							expanded: readmeOpen,
						}),
						h("span", { key: "spacer", className: "dsh-gc-spacer" }),
						button(t2("refresh"), () => void connection.load(), { disabled: connection.busy !== undefined || loading }),
					]),
				);

				const diagnostics = [];
				const network = status?.network;
				if (network !== undefined && network !== null) {
					const ok = network.ok === true;
					diagnostics.push(
						h(
							"p",
							{ key: "network", className: `dsh-gc-diag-text${ok ? "" : " dsh-gc-warn"}` },
							`${t2("networkLabel")}：${ok ? `${t2("networkOk")}（${network.ms}ms · ${network.ip ?? "?"}）` : `${t2("networkFail")}（${network.signature}${network.error === undefined ? "" : ` · ${network.error}`}）`}`,
						),
					);
				}
				if (connection.support.hostOpen !== true) {
					diagnostics.push(h("p", { key: "legacy", className: "dsh-gc-diag-text dsh-gc-warn" }, t2("legacyHost")));
				}
				if (connection.arming === true) {
					diagnostics.push(h("p", { key: "arming", className: "dsh-gc-diag-text" }, t2("arming")));
				} else if (connection.armed !== undefined) {
					diagnostics.push(
						h(
							"p",
							{ key: "ready", className: "dsh-gc-diag-text" },
							`${t2("readyHint")}（${t2("userCodeLabel")} ${connection.armed.userCode}）`,
						),
					);
				} else if (connection.armError !== undefined) {
					diagnostics.push(
						h("p", { key: "armError", className: "dsh-gc-diag-text dsh-gc-warn" }, `${t2("armFailed")}${connection.armError}`),
					);
				}
				if (config !== undefined) {
					const flow = config.effectiveFlow === "callback" ? t2("flowCallback") : t2("flowDevice");
					diagnostics.push(
						h(
							"p",
							{ key: "meta", className: "dsh-gc-diag-text" },
							`${t2("flowLabel")}：${flow} · ${t2("scopesLabel")}：${config.scopes} · ${BUILD_MARK}`,
						),
					);
				}

				if (connection.support.log === true) {
					const entries = connection.logEntries;
					const meta = connection.logMeta;
					diagnostics.push(
						h("div", { key: "log", className: "dsh-gc-diag-block" }, [
							h("div", { key: "head", className: "dsh-gc-diag-head" }, [
								h("h5", { key: "title", className: "dsh-gc-diag-title" }, `${t2("logTitle")}（${entries.length}）`),
								h("div", { key: "actions", className: "dsh-gc-actions" }, [
									button(t2("logRefresh"), () => void connection.loadLog(), { variant: "ghost" }),
									meta?.available === false
										? null
										: button(t2("logCopyPath"), () => void copy(meta?.file ?? "", t2("copied")), { variant: "ghost" }),
								]),
							]),
							entries.length === 0
								? h("p", { key: "empty", className: "dsh-gc-diag-text" }, t2("logEmpty"))
								: h(
										"div",
										{ key: "list", className: "dsh-gc-logbox" },
										entries.map((entry) =>
											h("div", { key: `entry-${entry.seq}`, className: "dsh-gc-logline" }, [
												h("span", { key: "time", className: "dsh-gc-logtime" }, clockOf(entry.ms)),
												h(
													"span",
													{ key: "event", className: "dsh-gc-logmark", "aria-hidden": "true" },
													entry.level === "error" ? "✖" : entry.level === "warn" ? "⚠" : "·",
												),
												h("span", { key: "msg", className: "dsh-gc-logmsg" }, entry.message),
											]),
										),
									),
							meta?.degraded === undefined
								? null
								: h("p", { key: "degraded", className: "dsh-gc-diag-text dsh-gc-warn" }, meta.degraded),
							meta?.file === undefined
								? null
								: h("p", { key: "file", className: "dsh-gc-mono dsh-gc-diag-text" }, `${t2("logFile")}：${meta.file}`),
							connection.logError === undefined
								? null
								: h("p", { key: "logError", className: "dsh-gc-diag-text" }, connection.logError),
						]),
					);
				} else {
					diagnostics.push(h("p", { key: "logUnavailable", className: "dsh-gc-diag-text" }, t2("logUnavailable")));
				}
				diagnostics.push(h("p", { key: "revoke", className: "dsh-gc-diag-text" }, t2("revokeHint")));

				if (loaded) {
					lines.push(
						h("details", { key: "diag", className: "dsh-gc-diag" }, [
						h("summary", { key: "summary" }, [
							h(
								"svg",
								{
									className: "dsh-gc-chevron",
									viewBox: "0 0 16 16",
									width: 12,
									height: 12,
									fill: "none",
									"aria-hidden": "true",
								},
								h("path", {
									d: "m6 3.5 4.5 4.5L6 12.5",
									stroke: "currentColor",
									strokeWidth: 1.5,
									strokeLinecap: "round",
									strokeLinejoin: "round",
								}),
							),
							h("span", { key: "label" }, t2("diagnostics")),
						]),
						h("div", { key: "body", className: "dsh-gc-diag-body" }, diagnostics),
						]),
					);
				}

				if (primitives.Modal !== undefined && primitives.MarkdownText !== undefined) {
					const language = t2("readmeLang") === "en" ? "en" : "zh";
					const readme = README_TEXT[language] ?? README_TEXT.zh;
					lines.push(
						h(
							primitives.Modal,
							{
								key: "readme",
								open: readmeOpen,
								onClose: () => setReadmeOpen(false),
								title: t2("readmeTitle"),
								closeLabel: t2("close"),
								className: "dsh-gc-readme-dialog",
								contentClassName: "dsh-gc-readme-content",
								footer: button(t2("close"), () => setReadmeOpen(false), { key: "readmeClose" }),
							},
							h(
								"div",
								{ key: "readmeBody", className: "dsh-gc-readme" },
								h(primitives.MarkdownText, {
									text: readme,
									labels: {
										code: { copyLabel: t2("copy"), copiedLabel: t2("copied") },
										footnotes: t2("footnotes"),
									},
									omitHtml: true,
								}),
							),
						),
					);
				}

				return h("div", { className: "dsh-gc-panel", "data-state": panelState }, lines);
			}

			// keyed 槽位：key 必须是**组合包的包名**，页面据此判断「这个 bundle 自带配置」，
			// 并把卡片渲染在它自己的页面里（描述与组件行之间）。写成 id 或行 id 会静默不显示。
			ctx.effect(
				() =>
					ctx.slots.inject("plugins.bundle.config", () =>
						ctx.slots.register(
							{
								name: "plugins.bundle.config",
								key: PKG,
								locale: NS,
							},
							Card,
						),
					),
				"dsh-github-connect: bundle config card",
			);
		}

		exports.NS = NS;
		exports.PKG = PKG;
		exports.apply = apply;
		exports.inject = ["slots", "locale"];
		return module.exports;
	},
});
