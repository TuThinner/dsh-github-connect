# dsh-github-connect · 离线测试

这里的测试**完全离线**：所有「网络」交互都打到测试进程内起的 `node:http` 假 GitHub，
不发一个真实请求、不需要网络、也不会碰到真实令牌。

## 运行

在仓库根目录：

```powershell
$env:NODE_OPTIONS=""
node --test --test-isolation=none test/apply.test.mjs test/client.test.mjs test/config.test.mjs `
  test/connection.test.mjs test/e2e.test.mjs test/log.test.mjs test/oauth.test.mjs `
  test/opener.test.mjs test/routes.test.mjs
```

> `--test-isolation=none` 让所有文件在同一个进程里跑。在受限沙箱（例如 DSH 自己的工作区沙箱）里
> 这是必需的：默认的「每个文件一个子进程」模式会因为禁止子进程管道（`spawn EPERM`）而失败。
> `$env:NODE_OPTIONS=""` 用来清掉可能干扰的继承参数。

## 各文件覆盖什么

| 文件 | 覆盖 |
| --- | --- |
| `oauth.test.mjs` | 授权引擎：设备码、轮询（`authorization_pending` / `slow_down` / `expired_token` / `access_denied` / 取消 / 超时 / 网络失败）、入口竞速回退、本地回调（client secret 与 PKCE、state 校验、端口占用、服务一定关闭）、令牌不外泄 |
| `connection.test.mjs` | 连接状态机：起始状态、身份校验、写入凭据、重复 start 复用、取消、断开、权限归一化，以及「校验暂时失败不该被当成未连接」 |
| `client.test.mjs` | 浏览器半边渲染（影子 React + 假 DOM/定时器/剪贴板，把 `lib/client.js` 当**真模块**加载）：首屏/加载/失败/授权/已连接、README 弹窗与正文同步、4 条桥接测试 |
| `routes.test.mjs` | 端点表与安全：缺自定义头 403、跨源 403、loopback 同源放行、405、500、令牌不外泄，以及只读的自检端点 |
| `config.test.mjs` | 配置归一化：默认值、非法值收敛、数值夹取、数组过滤、不改入参 |
| `apply.test.mjs` | 真实 `apply()` + 假 cordis 上下文：服务/端点/命令都挂上、缺服务也能装载、自检报告装载事实 |
| `e2e.test.mjs` | 真引擎 + 真状态机 + 真端点 + 假 GitHub：完整设备流、本地回调（真回环回调）、取消、网络坏掉 |

## 假 GitHub 实现了什么

`startFakeGitHub()` 监听 `127.0.0.1:0`，只实现四个端点：

- `POST /login/device/code` → `{device_code, user_code, verification_uri, expires_in, interval}`（**故意不带** `verification_uri_complete`，与 GitHub 现状一致）；
- `POST /login/oauth/access_token` → 按队列依次返回脚本化响应（`authorization_pending` / `slow_down` / 令牌 / 错误）；
- `GET /user` → 校验 `Authorization: Bearer`，成功时带 `x-oauth-scopes`；
- `GET /login/oauth/authorize` → 302 回 `redirect_uri?code=...&state=...`（可篡改 state 以验证校验逻辑）。

「入口不可用」用两种办法模拟：`getClosedPort()`（连接被拒 → `ECONNREFUSED`）、
`startResetServer()`（接受连接后立刻 `destroy()` → `ECONNRESET`）；
「TCP 通但答 404/400 的边缘节点」用一个小 HTTP 服务模拟 —— 这正是入口竞速要解决的问题。

## 两个与环境有关的细节

1. 未知逻辑主机（如 `github.invalid`）的解析**不一定**是 `ENOTFOUND`：也可能是 DNS 超时后的
   `ETIMEDOUT`（两条回退用例因此各耗时约 5 秒，这 5 秒花在系统 DNS 上，不受 `timeoutMs` 约束）。
   断言因此接受 `ENOTFOUND | EAI_AGAIN | ETIMEDOUT`。
2. `startCallbackFlow` 的 `onWaiting` 一定在**第一个 `await` 之后**才被调用 —— `server.listen()`
   的绑定是异步的（`server.address()` 在 `listen()` 返回时还是 `null`）。也就是说任何同步调用方
   都不可能在同一 tick 拿到 `authorizeUrl`，必须等 `onWaiting`（或下一次 `status()`）。
