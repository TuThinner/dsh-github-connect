# dsh-github-connect

把「用浏览器授权连接 GitHub」这件事**收进 DSH 插件里**：不再有外部脚本、不再有粘贴 Token 的输入框、不再需要智能体在对话里转述设备码。

- **卡片**：插件页里多一张「GitHub 连接」卡片。点一下按钮 → 自动打开 GitHub 授权页（地址里已带好用户码）+ 用户码已进剪贴板 → 你点 Authorize → 令牌自动写进 DSH 凭据库，卡片状态变成「已连接 · 你的账号」。
- **命令**：`/github-connect`、`/github-status`、`/github-disconnect`。TUI / headless 客户端没有卡片，但有命令，功能等价。
- **服务**：宿主侧提供 `githubConnect` 服务（`status/peek/start/cancel/refresh/disconnect/configSummary`），别的插件可以直接用，令牌永不外露。

> 承重不变量：**令牌只在宿主侧流转**。卡片、命令输出、日志、错误信息里都不会出现令牌明文；凭据只有一个引用名（默认 `GITHUB_TOKEN`），值由 DSH 自己的凭据库保管。

---

## 1. 安装

### 1.1 本机桌面客户端（一次性）

```powershell
# 在本仓库里，任选其一：
node work\dsh-github-connect\install.mjs            # 默认装到 %DSH_HOME%\profiles\desktop
node work\dsh-github-connect\install.mjs --dry-run  # 只打印将要做的事
node work\dsh-github-connect\install.mjs --profile <某个 profile 目录>
```

安装器做四件事，全程**不联网、不调用 pnpm**：

1. 复制插件负载到 `<profile>\local-plugins\dsh-github-connect`；
2. 在 `<profile>\package.json` 里登记依赖 `"dsh-github-connect": "file:local-plugins/dsh-github-connect"`，并把包名追加进 `dsh.profile.bundles`（bundle 的 `cordis.patch.yml` 会插入插件行）；
3. 在 `<profile>\node_modules` 下建目录联接指向该副本（pnpm 之后的安装会因为 manifest 里已声明 `file:` 依赖而接管它，不会误删）；
4. 备份原 `package.json` 到插件目录的 `backup\`，并校验 `dsh.bundle.patch` 与 `dsh.client` 声明。

也可以双击 `安装.cmd`（用 DSH 自带运行时跑同一条命令）。**装完需要重启客户端**：bundle 层在启动时组合。

### 1.2 其它客户端 / 发布形态

插件是标准 DSH bundle 包（`dsh.bundle.patch` + `dsh.client`），所以发布后可直接：

```powershell
pnpm add dsh-github-connect --save-exact
# 再把包名追加进该客户端的 dsh.profile.bundles
```

### 1.3 卸载 / 回滚

```powershell
node work\dsh-github-connect\install.mjs --uninstall   # 或双击 卸载.cmd
```

会删除依赖项与 bundle 登记、删掉 `local-plugins` 副本与联接，并把被删前的 manifest 存进 `backup\`。要整体回滚 profile，就用 `backup\package.json.*` 覆盖回去再重启。

卸载（或 `POST /dsh-github-connect/disconnect`、或 `/github-disconnect`）只删**本机凭据引用**；要彻底撤销授权，去 <https://github.com/settings/applications> 里删掉对应授权（设备流用的是 GitHub CLI 的公开 client id，显示名是 *GitHub CLI*）。

---

## 2. 使用

### 2.1 卡片（web / 桌面客户端）

1. 打开**插件页** → Official 组里找 **GitHub 连接**（id `dsh-github-connect`，与既有的 `dsh-github` 卡片并存，互不替换）。
2. 卡片摘要行直接显示状态：`已连接 · <账号>` / `未连接` / `等待授权 · <用户码>`。
3. 展开卡片 → 点「连接 GitHub」：
   - 自动 `window.open` 打开 `https://github.com/login/device?user_code=<码>`；
   - 用户码同时写进剪贴板（授权页的输入框为空就 Ctrl+V）；
   - 卡片上用大号字显示用户码 + 剩余有效期倒计时 + 「复制用户码 / 复制授权链接 / 打开授权页 / 取消」。
4. 在浏览器里确认是你本人并点 **Authorize**。插件在后台轮询，成功后自动写凭据，卡片变为「已连接」并显示账号与权限。
5. 已连接状态下还有「重新授权」与「断开」。

为什么还要用户码这一步：GitHub 的 device code 响应实测只有 `device_code / user_code / verification_uri / expires_in / interval`，**没有** `verification_uri_complete`（见 `lib/oauth.js` 顶部注释与 `research/` 里的探测记录），所以只能在 URL 上带 `?user_code=` 预填——尽力而为，输入框为空时才需要粘贴。想要**完全零输入**，见 §4 的本地回调流程。

### 2.2 斜杠命令（任意客户端）

| 命令 | 作用 |
| --- | --- |
| `/github-connect` | 申请设备码，把码与授权地址打印出来，后台等待授权完成并在会话里通知结果 |
| `/github-status` | 报告身份、权限、凭据引用名；未连接时给出最近一次失败原因 |
| `/github-disconnect` | 删除凭据引用 |

### 2.3 给别的插件用（宿主服务）

```js
ctx.inject(['githubConnect'], (ctx) => {
  const status = await ctx.githubConnect.status();   // {connected, login, scopes, error, pending}
  const snapshot = ctx.githubConnect.peek();         // 只读缓存，不联网
  await ctx.githubConnect.start();                   // 开始一次授权（已在授权中则复用）
});
```

`status()` 会联网校验令牌；界面轮询用 `peek()`（1.5 秒一次也不心疼）。`configSummary()` 只报「有没有 clientSecret」，不报值。

### 2.4 卡片页脚会显示版本号

卡片页脚长这样：`… · 授权流程：设备授权 · 权限：repo read:org · dsh-github-connect v0.1.0`。写上版本号是因为这个半边没有构建步骤、也读不到 `package.json`，而"界面上这版到底是新的还是旧的"（客户端不重启就不会热更）原本只能靠猜。`tools\boot-probe.mjs` 会核对「线上那份文件里的版本 == `package.json` 里的版本」，`test/client.test.mjs` 也会断言两者一致——所以页脚那串版本号是可信的。

---

## 3. 配置

行配置写在 profile 的 bundle patch 或 `cordis.patch.yml` 覆盖里（整行替换，不做深合并）：

```yaml
- insert:
    - id: dsh-github-connect
      name: dsh-github-connect
      config:
        refName: GITHUB_TOKEN
        flow: auto
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `refName` | `GITHUB_TOKEN` | 凭据引用名。默认值就是 `@perrylink/dsh-github` 等插件直接解析的那个，所以装完两边立刻互通 |
| `scopes` | `repo read:org` | 申请的 OAuth 权限（空格分隔） |
| `flow` | `auto` | `auto` = 有 `clientSecret` 走本地回调，否则设备流；`device` / `callback` 强制指定 |
| `clientId` | GitHub CLI 的公开 id | 要零输入的本地回调流程时，填自己的 OAuth App id |
| `clientSecret` | 空 | 只有本地回调流程需要。留空即设备流 |
| `githubHost` | `github.com` | GitHub Enterprise 改这里 |
| `githubProtocol` | `https` | 只在自建/内网 Enterprise 走明文时改 `http` |
| `githubPort` | `0` | `0` = 按协议取默认端口；Enterprise 自定义端口填这里 |
| `apiHost` | `api.github.com` | 校验令牌身份用的 API 主机（Enterprise 填自己的） |
| `ipCandidates` | 见 §5 | **github.com** 的备用入口列表，DNS 被污染时用；**会整体覆盖默认值** |
| `apiIpCandidates` | 空 | **api 主机**自己的备用入口，默认留空（只直连）。两个主机的列表必须分开：把 github.com 的边缘地址套到 api.github.com 上只会拿到 301 |
| `preferDirect` | `true` | `false` = 跳过「先按 DNS 直连」，直接打备用入口（省掉一次黑洞超时） |
| `callbackPort` | `8919` | 本地回调的首选端口，`0` = 系统分配 |
| `requestTimeoutMs` | `20000` | 单次请求超时 |

配置没有 schema（见 §7），所以**非法值会被静默收敛成默认值**，不会让插件加载失败；取值规则与夹取区间见 `lib/config.js` 的 `normalizeConfig`。

---

## 4. 零输入的本地回调流程（可选）

设备流需要用户码，是因为 GitHub 不给 `verification_uri_complete`。如果你愿意注册一个自己的 OAuth App：

1. <https://github.com/settings/developers> → New OAuth App，Authorization callback URL 填 `http://127.0.0.1:8919/callback`；
2. 把 `clientId`、`clientSecret` 填进行配置，`flow` 设为 `callback`（或留 `auto`）；
3. 之后点「连接 GitHub」只会打开授权页，回调由插件在本机 `127.0.0.1` 起的临时服务接收，**用户不需要输入任何码**。

细节：`start()` 会等本地服务真正 `listen` 成功再返回授权地址——`server.listen()` 的绑定是异步的，而授权 URL 里的 `redirect_uri` 一旦端口写错，GitHub 就会把授权码回调到没人监听的地方。这条时序在 `lib/connection.js` 的 `beginCallbackFlow()` 里有注释，也有专门的回归用例。

引擎本身也实现了 PKCE（`startCallbackFlow` 在没有 `clientSecret` 时自动启用），但 GitHub OAuth App 对 PKCE 的支持随场景而异，所以本插件的 `flow: callback` 仍要求 `clientSecret`，缺了会日志告警并回退设备流。

---

## 5. 网络适配：DNS 黑洞与备用入口

本机（以及不少国内网络）的 `github.com` 解析结果 TCP 直接超时，而 `api.github.com` 正常。插件的传输层因此有两条路：

- **先直连**（默认，`preferDirect: true`）：正常网络下这一步就用上了；
- 只有碰上**连接类失败**（超时 / ECONNRESET / ENOTFOUND / EAI_AGAIN / ECONNREFUSED…）才换 `ipCandidates` 里的 IP。HTTP 状态码（4xx/5xx）不算传输失败，原样返回给上层判断。

备用入口**不是顺序试，而是并发竞速**，规则是：

1. 谁先给出 **2xx** 谁赢，拿到就掐掉其它还在飞的连接；
2. 全都不是 2xx 时，才取最先返回的那个响应（保留「状态码交给上层判断」的原语义）；
3. 全都连不上，返回结构化的失败清单（`describe().attempts`）。

这一步不是过度设计，而是踩出来的：GitHub 的边缘节点里有不少**「TCP 能连通、但对你请求的主机名答 404/400」**。顺序回退会被这种节点**提前截胡**——明明列表后面有能答 200 的入口也走不到，用户看到的就是「申请设备码失败」。竞速把这个问题结构性解决掉（`test/oauth.test.mjs` 里有这条回归用例）。

另外传输层会**记住本次进程里成功的那个入口**（按 endpoint 分键），后续请求直接打它，不再交一次试错成本。

换 IP 时 **TLS SNI 与 `Host` 头仍然是 `github.com`**，所以证书照常按域名校验，不是「关掉校验」的野路子。

入口的可用性**会漂移**：实测 2026-10-30 深夜只有 `140.82.121.3` 能返回 200 设备码，10-31 就变成 `140.82.112.3`（121.3 变成黑洞）。所以默认列表放了一组较宽的候选集合（10 个），并靠「竞速 + 记住赢家」自己挑。

DoH 试过：阿里/腾讯的 DoH 都能查到 `github.com` 的 A 记录，但**查到的 IP 当下同样连不上**，所以不能只靠 DoH——它顶多是把新鲜 IP 加进候选。需要重新摸底时：

```powershell
node work\dsh-github-connect\tools\probe-device-code.mjs          # 逐入口实测，打印可用/不可用 + 耗时
node work\dsh-github-connect\tools\probe-doh.mjs                   # 顺带验证 DoH 能不能用、查到的 IP 是否可用
```

把可用的填进行配置 `ipCandidates`（不必改代码）。只想省掉每次直连的黑洞等待，就把 `preferDirect` 设成 `false`。

---

## 6. 数据通道与安全

**通道**：宿主用 `ctx.webServer.register({kind:'exact', path, handler})` 挂一组**同源 HTTP 端点**，卡片用 `fetch` 调它们。

- 为什么不用自定义 RPC：DSH 的 host↔client 远程调用必须由 Typert 描述符声明，官方靠未随运行时发布的生成器产物（详见 `research/client-plugin-api.md` §4）。而 `webServer.register` 是官方公开且被 `dsh-client-hmr` / `dsh-client-modules` / `dsh-host-open-in-app` 在用的稳定接口。
- 端点：`GET /dsh-github-connect/{status,peek,selfcheck}`、`POST /dsh-github-connect/{start,cancel,refresh,disconnect}`。
- **`/selfcheck` 是给"线上到底跑的哪一版"用的**：壳的会话令牌拿不到（`/` 与 `/plugins` 未鉴权是 401），所以「客户端里的卡片长什么样」原本只能靠肉眼。这个端点不需要壳令牌，插件自己的行一旦装载它必然存在（**能回答即证明行活着**），并报出客户端模块图里那份卡片的**路径 + 字节数 + sha256**。外部拿它和工作区源码比一下，就能证明「线上即将渲染的卡片就是源码里这一版」，不必去猜。它同时报 `features` 代次标记，用来区分历史版本。
- 双重校验：必须带自定义头 `x-dsh-github-connect: 1`，且 `Origin`（若有）必须是**本站**。前者会让跨源请求触发预检并被浏览器拦下，后者直接 403——挡掉其他本地网页的 CSRF 式调用。方法不匹配 405，未注册路径 404（exact 路由）。
- 「本站」按**同端口的各种 loopback 写法**判定（`127.0.0.1` / `localhost` / `[::1]`）。这不是放水：`webServer.getOrigin()` 报的是绑定地址（`http://127.0.0.1:3928`），而用户完全可能用 `http://localhost:3928` 打开客户端——同一个服务、同一个端口。严格比字符串的后果实测过：从 localhost 打开时卡片状态一切正常，**所有按钮都 403**，看起来就是「点了没反应」。
- 端点只监听本机（`127.0.0.1`），且返回体里没有令牌。

**凭据**：一律走 `ctx.credentials.set/unset`（DSH 的凭据 seam），不自己写 `.credentials.yaml`。这一步很关键：本机的凭据观察器只在**原子替换**（临时文件 + rename）时热发布，就地改写同一个文件不会被感知——踩过这个坑，见 `lib/connection.js` 的注释与旧的安装记录。

**令牌不出门**：`lib/oauth.js` 里所有对外可见文本都过 `scrubSecrets`，需要提及时只用 `maskSecret`（前几位 + 长度）；离线测试里专门有「令牌明文不出现在日志 / detail / 端点响应里」的用例。

---

## 7. 依赖与兼容（可复用的原因）

- **零第三方依赖，零 `@deepseek-ai/*` 依赖**。宿主把插件 import 进来时，裸名的解析不保证对任意插件目录成立：实测用普通 Node 从 profile 里 import 别的插件会 `Cannot find package '@deepseek-ai/schemastery'`。本插件只依赖 Node 内置模块（`node:http/https/crypto/fs/path`）和 cordis 上下文提供的服务，于是「能不能装、能不能加载」不再取决于解析细节。
  代价：没有 schemastery 的 `Config` schema，就没有自动生成设置表单（我们用卡片做 UI），也没有 schema 校验，所以 `lib/config.js` 用 `normalizeConfig` 自己收敛配置。
- **浏览器半边是经典脚本**（`window.__ModuleLoader__.load({id, factory})` + lazy-CJS），不是 ESM，也**不需要打包器**：只要 `require` 的是运行时种子表里的裸名（`react` / `react/jsx-runtime` / `@deepseek-ai/dsh-client-ui-primitives` 等 11 个）就行。
- `engines.dsh: ">=0.2.1-0 <0.3.0"`；`dsh.manifestVersion: 1`；`dsh.client.platform: web`。
- 非 web 客户端没有 `webServer` / 没有卡片：插件**照样加载**，功能由斜杠命令兜住（`ctx.inject` 只在服务存在时才挂对应部分）。

---

## 8. 目录结构

**分发给别的客户端**：`pnpm pack` 出来的 `dsh-github-connect-<版本>.tgz` 是**自洽**的——里面除了插件负载（`lib\`、`cordis.patch.yml`、`package.json`、两份 README）还带了 `install.mjs` 与两个 `.cmd` 双击壳，解包后直接 `node install.mjs --profile "<目标客户端 profile>"` 即可，不需要这个工作区。tar 里含中文文件名（`安装.cmd` / `卸载.cmd`），已在 Windows 上解包验证过文件名正常。

```
dsh-github-connect\
  package.json            # dsh.bundle.patch / dsh.client / exports["./client"] / engines
  cordis.patch.yml        # bundle patch：插入 id=dsh-github-connect 的行
  install.mjs             # 安装/卸载（幂等、离线、带备份）  ← 安装.cmd / 卸载.cmd 是它的双击壳
  lib\
    index.js              # 宿主薄适配层：normalizeConfig → 状态机 → provide 服务 + 端点 + 命令
    config.js             # 出厂常量 + normalizeConfig（刻意不依赖 schemastery）
    connection.js         # 连接状态机（依赖全注入，可离线单测）
    oauth.js              # 授权引擎：设备流 / 本地回调 / IP 回退 / 令牌遮蔽
    routes.js             # 同源 HTTP 端点 + 安全校验
    commands.js           # /github-connect、/github-status、/github-disconnect
    client.js             # 浏览器半边：插件页卡片（经典脚本，零打包）
  test\                   # 104 条离线测试（见 §9）
  tools\
    verify-all.mjs        # 一条命令跑完全部验证（离线测试 → 足迹/组合 → 真宿主端点）
    verify-install-cycle.mjs # 真跑一遍「卸载 → 回滚校验 → 重装 → 幂等 → dry-run」
    verify-installed.mjs  # 装到 profile 后、重启前的静态端到端校验
    verify-live-state.mjs # 真引擎 + 真凭据跑一遍状态机（只读，不打印令牌）
    check-privacy.mjs     # 「插件不带个人配置」的可执行检查（发布前强制跑）
    publish-set.mjs       # 发布集合的唯一权威定义（检查扫的和推送的是同一份）
    publish.mjs           # 推到 GitHub（Git Data API 一次提交）+ 逐文件 sha 对账
    verify-published.mjs  # 把仓库下载回来，在独立目录里跑测试 / 查隐私 / 装一遍
    probe-device-code.mjs # 逐入口实测 github.com 可达性，维护 ipCandidates
    probe-doh.mjs         # 验证 DoH 能否取到新鲜 IP、以及那些 IP 是否可用
    probe-served-diff.mjs # 比对「客户端正在服务的包」与工作区源码
    check-served-bundle.mjs # 问正在运行的客户端：插件端点在不在、这一版代码是哪一代

  本机专用、**不随仓库发布**（绑定本机 Electron / asar 布局）：`boot-probe.mjs`、
  `check-live-client.mjs`、`probe-client-graph.mjs`、`asar-identity.mjs`；
  另有 `backup\`、`research\`、`tools\probe-home\`、`*.out.*` 也一律不进仓库（见 `.gitignore`）。

```

---

## 9. 验证

**一条命令跑完全部验证**：

```powershell
node tools\verify-all.mjs             # 离线测试 + 足迹/组合 + 真宿主端点（含真网络）
node tools\verify-all.mjs --offline   # 跳过真网络那一步
```

**离线测试（104 条，不联网、不碰 profile）**：

```powershell
$env:NODE_OPTIONS=""
cd <仓库目录>
node --test --test-isolation=none test/apply.test.mjs test/client.test.mjs test/config.test.mjs `
  test/connection.test.mjs test/e2e.test.mjs test/oauth.test.mjs test/routes.test.mjs
```

必须带 `--test-isolation=none`：本机沙箱禁止子进程用管道，默认的多进程模式会 `spawn EPERM`。

| 文件 | 条数 | 覆盖 |
| --- | --- | --- |
| `test/oauth.test.mjs` | 32 | 设备流全路径（pending / slow_down / expired / denied / 取消 / 网络失败 / 超时）、IP 回退（含「404 边缘节点不能截胡能答 200 的入口」、「记住上次成功的入口」、**「回 301 的入口不能记成赢家」**、**「记住的入口变坏成 301 时自动改试别人」**）、本地回调（client secret 与 PKCE、state 不匹配、端口占用、服务一定关闭）、令牌不外泄 |
| `test/client.test.mjs` | 21 | **浏览器半边真的渲染**：极简 React 影子 + 假 fetch/定时器/clipboard，把 summary/page 每种状态都挂载一遍；自动打开授权页 + 自动复制用户码；双实例只弹一次窗；按钮 variant 合法；轮询只在等待授权时开、授权完成自动停；卸载清定时器；令牌不外泄；页脚版本号与 `package.json` 一致。其中 4 条是**桥接测试**（见下） |
| `test/connection.test.mjs` | 19 | 状态机：起始状态、身份校验、过期码、写入凭据、重复 start 复用、取消、断开、回调流程的时序、数组权限归一化；**校验语义：只有 401/403 才算掉线，3xx/网络失败保持已连接并标记未校验**、**api 主机与 github 主机的备用入口互不串用**、**开授权失败不冲掉已知状态** |
| `test/routes.test.mjs` | 13 | 端点表（含 `/selfcheck`）、缺头 403、跨源 403、loopback 同源放行、405、正常返回、抛错 500、令牌不外泄 |
| `test/config.test.mjs` | 9 | 默认值、非法值收敛、数值夹取、数组过滤、不改入参、`preferDirect`、`apiIpCandidates` 独立 |
| `test/apply.test.mjs` | 6 | 真 `apply()` + 假 cordis 上下文：服务/端点/命令都挂上；缺服务也能装载；自检经由真实 `apply()` 报告装载事实（有/无 `clientModules` 两种） |
| `test/e2e.test.mjs` | 4 | **真引擎 + 真状态机 + 真端点 + 假 GitHub**：设备流、本地回调（真回环回调）、取消、网络坏掉 |

`test/client.test.mjs` 值得单独说一句：卡片只能上手看，所以这里用「影子 React + 假 DOM」把 `lib/client.js` 当**真模块**加载（走 `window.__ModuleLoader__.load` 那条路，`require` 只允许种子表里的裸名，否则直接报错），把每个状态渲染一遍并点一遍按钮、放一遍定时器。它抓到的都是静态复核抓不到的东西——比如「详情页同时挂 summary 与 page 两个实例，会弹两次授权页」。

其中 4 条是**桥接测试**：把**真的** `routeTable` 接到卡片自己的 `fetch` 上（Origin 由测试补，模拟浏览器行为），中间只假掉 GitHub 本身。这样"卡片读的字段名"和"端点写的字段名"就绑在一起了——之前两边各喂各的假数据，字段一漂移两边都还是绿的，只有真实客户端里才会炸。桥接测试覆盖：未连接 → 点「连接 GitHub」→ 用户码取自真实 `/start` 返回体且已进剪贴板、授权页已自动打开 → 授权完成后卡片变「已连接」并显示真实身份；已连接时挂载即显示身份；断开真的删掉凭据；每次请求都带路由要求的自定义头。

**装到真实 profile 后的静态校验（重启前）**：

```powershell
node tools\verify-installed.mjs      # 足迹、客户端静态契约、组合后的行树、宿主服务是否齐全
```

**真宿主端到端（不重启客户端）**：

```powershell
cd tools
& "<bundled node>" boot-probe.mjs    # 纯 Node 复刻真实宿主启动（DSH_HOME 重定向到 tools\probe-home），
                                     # 然后 PHASE D 直接打本插件端点：403 / loopback 同源 / peek / status /
                                     # start（真设备码）/ cancel / 404，并核对客户端模块图里的包路径
```

最近一次结果：`phase D: 全部通过 ✔`（25 项），其中 `POST /start` 真的从 github.com 拿到了设备码（走竞速回退的传输层），线上卡片文件的版本号与 `package.json` 一致，`/selfcheck` 报出的卡片模块 sha256 与工作区源码**逐字节一致**（`4b8e586bda23…`，17092 字节）——这就是「客户端即将渲染的卡片 == 审过的那一份」的自动证据。

**正在运行的客户端里有没有这个包、是不是这一版**（推荐，重启后跑这一条）：

```powershell
node tools\check-live-client.mjs             # 自动在常见端口里找正在跑的客户端（也可传 URL）
```

它做四件事：① 打插件自己的端点（`/peek`、`/status`，含 403 头校验）；② 从 `/plugins/events` 读客户端模块图，确认本插件在图中且 bundle 抓得到；③ 把线上 bundle 与工作区 `lib/client.js` **逐字节比对**（先剥掉宿主追加的 `;\n//# sourceMappingURL=…` 包装，约 75 字节）；④ 读 `/selfcheck`，核对宿主自报的装载事实与卡片模块 sha256。全绿的话，「浏览器即将渲染的卡片 == 审过的那一份」就不再是推断。

辅助脚本：`tools\check-served-bundle.mjs`（走壳的 index.html，需要会话令牌，默认端口要手动传）、`tools\probe-served-diff.mjs`（线上 bundle 与源文件逐字节 diff，用来定位包装/缓存差异）。线路级结论仍以 `boot-probe.mjs` 的 PHASE D 为准（它连真网络）。

**真网络状态体检**（不重启、不写凭据，只读现有令牌并校验）：

```powershell
node tools\verify-live-state.mjs --home "<DSH 安装目录>"
```

它用**真实引擎 + 真实凭据**跑一遍状态机，断言 `warmup` 与连续三次 `status()` 都保持「已连接 + 已校验（登录名与权限）」，并检查 api 主机的备用入口列表是独立的。现场那个「授权成功后退出卡片再进就变未连接」的故障，复现与回归都靠它。配套的 `tools\probe-api-verify.mjs` 逐个入口量 api 侧的可达性（本机实测直连正常，`140.82.121.3` 之类 github.com 边缘会回 301）。

**安装 / 卸载 / 回滚（会写 profile）**：

```powershell
node tools\verify-install-cycle.mjs
```

它会真的卸载再重装，并断言：卸载后依赖与 bundle 都消失、副本与联接都被删、profile manifest **逐字段回到安装前的备份**（顺带抓住「卸载时误删别的插件」这类事故）；重装后副本与源码**逐文件哈希一致**、组合校验通过。最近一次：`安装/卸载/回滚：全部通过 ✔`。

### 9.5 与个人配置完全脱离（可执行检查）

「插件里不夹带个人配置」不靠人眼，靠三件东西：

```powershell
node tools\check-privacy.mjs --payload-only         # 只扫真正装进 profile 的负载（必须干净）
node tools\check-privacy.mjs --forbid "<你的登录名>" # 扫整个发布集合，可多次传自定义禁止项
```

1. **`tools/publish-set.mjs` 是发布集合的唯一权威定义** —— 「检查扫哪些文件」和「推送哪些文件」共用同一份代码，否则两者会悄悄分叉，检查就失去意义；
2. **`check-privacy.mjs`** 扫两类东西：机密形态（`gho_`/`ghp_`/`github_pat_`/`sk-`…，测试夹具走精确白名单）与环境信息（Windows 绝对路径、`/home/<user>`、以及 `--forbid` 传入的登录名/机器名），命中即非零退出；
3. **`publish.mjs` 把检查设成硬门槛** —— 不干净就拒绝推送，不存在「先推上去再说」。（这条门槛连作者自己都拦过一回：把真实登录名写进文档示例里，推送就被拒了。）

约定：**`lib/` + `package.json` + `cordis.patch.yml` + `install.mjs` 是安装负载**，必须绝对干净（不含令牌、不含任何本机路径、不含登录名）；`test/`、`tools/`、文档属于开发面，允许出现**故意**的假夹具，但同样不许出现真实机密与本机路径。测试夹具里的登录名一律用中性的 `octocat`，文档里的本机路径一律写成 `<DSH 安装目录>` 这类占位符。

### 9.6 发布与「发布件验证」

```powershell
node tools\publish.mjs --forbid "<你的登录名>"           # 默认建私有仓库，一次提交；先跑隐私检查，推完逐文件 sha 对账
node tools\verify-published.mjs --forbid "<你的登录名>"  # 把仓库下载回来，在独立目录里验证
```

`publish.mjs` 用 Git Data API（blob → tree → commit → ref）一次提交，不依赖本机 `git`，令牌只在内存里过一遍 HTTP 头（来源：`GITHUB_TOKEN` 环境变量或 `<DSH_HOME>\.credentials.yaml`，全程不打印）。推送后它把 GitHub 返回的每个 blob sha 与本机按 `sha1("blob <长度>\0" + 内容)` 算出的值逐一对账。

`verify-published.mjs` 则回答「**发出去的那份能不能独立成立**」：从 GitHub 下载归档 → 在独立目录里跑完整 104 条测试 → 对**远端内容**再跑一次隐私检查 → 往一个临时 profile 装一遍再卸一遍。最近一次：`发布验证：全部通过 ✔`（104/104、隐私干净、装/卸干净）。

---

## 10. 已知限制与未完成

- **卡片渲染需要重启客户端后人工确认**：宿主的行、服务、端点、客户端模块图在真宿主里都实测通过，卡片也有 16 条离线渲染测试（真实模块 + 影子 React），但「肉眼看到卡片、点按钮弹授权页」只能在真实客户端里完成，且第一次装载必须重启（bundle 层在启动时组合）。
- **入口可用性会漂移**：见 §5。插件已经用「并发竞速 + 记住赢家」把这件事变成一个可自愈的问题，但候选池本身仍可能整体失效，那时用 `tools/probe-device-code.mjs` 重测并更新 `ipCandidates`。
- **设备流仍需一次用户码确认**：GitHub 不返回 `verification_uri_complete`。要完全零输入，用 §4 的自有 OAuth App。
- **没有自动生成设置表单**：这是「零 `@deepseek-ai/*` 依赖」的代价，也是刻意的取舍（卡片就是我们的 UI）。
- 与本仓库里早期的 `work\github-plugin\`（独立脚本 `github-connect.mjs` + `连接GitHub.cmd`）的关系：**那套已被本插件取代**，只保留为历史记录与安装记录。
- `tools\probe-home\` 是探针用的**一次性 DSH home**（`DSH_HOME` 重定向到这里，绝不动你真实的 home）；里面的 `.credentials.yaml` 只是为了满足「必装行」的空占位，**不要把真凭据拷进去**；分享插件目录前可以整个删掉。探针会向 github.com 真发一次设备码申请（随后立刻取消），不会消耗或泄露任何凭据。

---

## 11. 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| 插件页没有卡片 | 没重启（bundle 在启动时组合）；或 `dsh.profile.bundles` 没写进本插件。跑 `tools\verify-installed.mjs` 看「本插件的行出现在树里」这一项 |
| 卡片在，但按钮点了报「出错了：cross-origin request refused」 | 这是 403：Origin 校验没过。`127.0.0.1` / `localhost` / `[::1]` 同端口都算同源，若仍报错说明是别的来源（例如从另一个端口的页面打开）。看 `routes.js` 的 `allowedOrigins()` |
| 卡片在，但按钮点了没反应 | 打开 DevTools 看 `fetch` 结果：405 = 方法不对，404 = 端点没挂上（宿主侧 `webServer` 服务缺失）。也可能是宿主还是旧代码（没重启） |
| 日志报 `申请设备码失败：read ECONNRESET / ETIMEDOUT` | 候选入口当下全不可用。跑 `tools\probe-device-code.mjs` 换 `ipCandidates`；`tools\probe-doh.mjs` 能顺带看 DoH 查到的 IP 是否可用 |
| 连上别的插件却说没有令牌 | 旧版插件就地改写 `.credentials.yaml` 不会被热发布。现在统一走 `ctx.credentials.set`（原子替换），不应再出现；若出现，重启一次 |
| 授权完成但卡片仍显示「等待授权」 | 关掉再打开卡片（状态来自 `/peek` 缓存 + `/status` 联网校验） |
| 授权成功后退出卡片、再进就变「未连接」（已修，若在旧版上遇到请重启客户端） | 真凶不是没写进凭据库（那份写成功了），而是令牌校验被一个**错 vhost 的备用入口**用 301 截胡，而旧的刷新逻辑把「没校验上」当成「未连接」。现在：① 备用 IP 按主机分配（api 主机默认只直连，不套 github 的边缘地址）；② 只有 2xx 的入口才会被「记住」；③ 表头入口回 3xx 时继续试别人；④ 只有 401/403 才算令牌失效，其它失败保持「已连接 · 未校验」并在卡片上说明原因。 |
| 卡片显示「已连接」但又带一行「令牌在，但这次没能校验（HTTP 3xx/5xx）」 | 这是上面第 ④ 条的预期表现：令牌还在、身份沿用上次结果，只是这次没联网校验成功。点「重新校验」或在网络恢复后自动恢复为已校验。 |
| 想看引擎到底用了哪个入口 | `lib/oauth.js` 的 `transport.describe() → {endpoint, mode:'direct'|'ip-fallback', lastEntry, attempts}`；`attempts` 会列出竞速里每个入口的成败与错误码 |
| 一次点「连接」弹了两个授权页 | 不应该发生（模块作用域的「只自动打开一次」守卫 + 双实例回归用例）。若出现，说明客户端没加载到当前版本的 `lib/client.js` |
| 卡片在，但行为像旧版（例如仍会弹两次授权页） | 宿主给 bundle 的 `rev` 参数**不随文件内容变化**，浏览器可能命中旧缓存。先 Ctrl+Shift+R 硬刷新，仍不对就重启客户端；然后用 `tools\check-live-client.mjs` 看线上 bundle 是否逐字节等于源码 |
| 手工比对时发现线上 bundle 的 sha256 与源码不同 | 宿主会把 `;\n//# sourceMappingURL=…&rev=…\n`（约 75 字节）追加在源文件后面再发给浏览器。先剥掉这段包装再比，或直接看 `/selfcheck` 报的 `client.sha256`（它算的是磁盘上的源文件） |
