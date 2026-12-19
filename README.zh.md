# dsh-github-connect

在 DeepSeek Harness（DSH）的插件页完成 GitHub 浏览器授权。令牌由 DSH 凭据库保管，其他插件和工具可以通过凭据引用使用它。插件本身不保存 GitHub 数据。

## 快速开始

1. 打开 **插件 → 已安装插件 → GitHub 连接**。
2. 点 **连接 GitHub**。DSH 会用系统默认浏览器打开 GitHub 授权页，用户码也会自动复制到剪贴板。
3. 在 GitHub 页面确认代码并点 **Authorize**。如果输入框是空的，按 `Ctrl+V` 粘贴。
4. 回到 DSH。状态会自动变成 **已连接**，不需要手动刷新。

### 页面上的操作

| 状态 | 可以做什么 |
| --- | --- |
| 未连接 | 点 **连接 GitHub** 开始；点 **刷新状态** 重新读取授权状态。 |
| 等待授权 | 复制显示的一次性代码，或点 **再打开一次** 打开授权页。点 **取消** 结束本次授权。 |
| 已连接 | 查看当前账号和权限；点 **重新授权** 重新走一遍授权，或点 **断开** 删除本机凭据。 |

卡片上的 **使用说明** 会打开这份文档；**排查问题** 默认折叠，里面有连接日志、授权流程和当前网络可达性。

没有看到授权页时，先点 **再打开一次**。如果浏览器完全无法访问 GitHub，可以换一个可用网络或浏览器后再试；详情见 [网络不通时](#网络不通时)。

想彻底撤销授权：先在卡片点 **断开**，再到 GitHub 的 **Settings → Applications** 删除 **GitHub CLI** 的授权并撤销对应令牌。

## 安装

需要 DSH `>=0.2.1-0 <0.3.0` 和 Node `^22.19.0 || >=24.0.0`。

### 通过 DSH 插件页安装

在 **插件 → 添加插件** 中选择本仓库目录（或仓库的 Git 地址），按界面提示安装并启用。装好后重启 DSH，让组合包进入插件树。

### 用仓库里的安装器

```powershell
git clone <本仓库地址>
cd dsh-github-connect
node install.mjs --profile "<profile 目录>"
```

- 不写 `--profile` 时，默认使用 `<DSH_HOME>/profiles/desktop`。
- 安装器会复制插件文件、写入 profile 的依赖与 bundle 列表，并备份原 `package.json`；不需要联网。
- Windows 上也可以双击 `安装.cmd`。
- 卸载：`node install.mjs --uninstall --profile "<profile 目录>"`，或双击 `卸载.cmd`。
- 安装或卸载后需要重启 DSH。

## 权限与隐私

- 默认申请 OAuth 范围 `repo read:org`，可以在插件行配置的 `scopes` 中修改。这是给后续使用 GitHub 的插件和工具申请的权限；本插件自己只读取连接状态、账号名和权限列表。
- 凭据引用默认叫 `GITHUB_TOKEN`。令牌值只写入 DSH 的用户凭据库（由 `ctx.credentials` 管理），不会出现在卡片、命令输出、连接日志或错误信息里。
- 连接日志默认写到 `<DSH_HOME>/logs/dsh-github-connect/connect-YYYY-MM-DD.jsonl`，保留 14 天，只在本机。
- 本仓库不包含令牌、`.credentials.yaml`、账号连接信息、个人路径、运行日志或本机 profile。
- 发布前和发布后各做一遍隐私扫描，详见 [开发与验证](#开发与验证)。

## 配置

配置写在 profile 的 bundle patch 或行配置中。例如：

```yaml
- insert:
    - id: dsh-github-connect
      name: dsh-github-connect
      config:
        refName: GITHUB_TOKEN
        scopes: repo read:org
        flow: auto
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `refName` | `GITHUB_TOKEN` | DSH 凭据库里的引用名。 |
| `scopes` | `repo read:org` | 向 GitHub 申请的 OAuth 范围。 |
| `flow` | `auto` | `auto` 先试设备流再回退本地回调；也可固定为 `device` 或 `callback`。 |
| `clientId` | GitHub CLI 的公开设备流 ID | 想使用自己的 OAuth App 时可以覆盖。 |
| `clientSecret` | 空 | 只有部分 `callback` 流程需要；不要提交到仓库。 |
| `githubHost` / `githubProtocol` / `githubPort` | `github.com` / `https` / `0` | GitHub Enterprise 的主机配置。 |
| `apiHost` | `api.github.com` | 校验令牌时使用的 API 主机。 |
| `ipCandidates` / `apiIpCandidates` | 内置列表 / 空 | 特殊网络下分别给两个主机使用的 IP 候选。 |
| `preferDirect` | `true` | 是否先直接连接，再尝试 IP 候选。 |
| `callbackPort` | `8919` | 本地回调流程优先使用的回环端口。 |
| `requestTimeoutMs` | `20000` | 单次请求超时时间。 |

## 其它入口

### 斜杠命令

没有浏览器界面的客户端可以使用：

| 命令 | 作用 |
| --- | --- |
| `/github-connect` | 申请设备码并等待授权。 |
| `/github-status` | 查看当前账号、权限与凭据引用。 |
| `/github-disconnect` | 删除本机凭据引用。 |

### 宿主服务

```js
ctx.inject(['githubConnect'], (ctx) => {
  const status = await ctx.githubConnect.status();
  const cached = ctx.githubConnect.peek();
});
```

`githubConnect` 提供 `status`、`peek`、`arm`、`claim`、`start`、`cancel`、`refresh`、`probeNetwork`、`disconnect`、`configSummary`、`logPath`。令牌值不会通过这个服务暴露。

## 网络不通时

部分网络会把 `github.com` 解析到不可达的地址。插件在申请设备码时会先直连，失败后并发尝试 `ipCandidates`；尝试 IP 时仍以 `github.com` 作为 TLS SNI 和 `Host`，证书仍按域名校验。可用的入口会在当前进程内记住。

这套候选入口只作用于宿主侧请求。浏览器仍按系统 DNS 访问 GitHub，因此如果浏览器打不开授权页，需要换用能够访问 GitHub 的网络或浏览器。卡片里的 **排查问题** 会显示授权页主机的可达性，以及授权页是否由宿主交给系统浏览器打开。

需要重新测量候选 IP 时看 [开发与验证](#开发与验证)。

## 开发与验证

插件分两半：

- `lib/index.js` 和 `lib/*`：宿主半区，使用 Node 内置模块和 DSH 提供的 `credentials`、`webServer`、`commands` 服务；
- `lib/client.js`：浏览器半区，使用 DSH 的模块加载器和 `plugins.bundle.config` 槽位（key 为包名 `dsh-github-connect`）。

```powershell
# 离线测试（不联网、不碰个人凭据）
node --test --test-isolation=none test/apply.test.mjs test/client.test.mjs `
  test/config.test.mjs test/connection.test.mjs test/e2e.test.mjs `
  test/log.test.mjs test/oauth.test.mjs test/opener.test.mjs test/routes.test.mjs

# 改完 README 后，把中英文正文同步进详情页的说明弹窗
node tools/embed-readme.mjs

# 确认 README 与页面内的正文一致
node tools/embed-readme.mjs --check

# 发布前检查：包含官方测试夹具白名单和环境信息规则
node tools/check-privacy.mjs
```

网络探测工具（会发真实请求，请只在需要排查网络时运行）：

- `node tools/probe-device-code.mjs`：测量各设备码入口的可用性；
- `node tools/probe-doh.mjs`：检查 DoH 解析与返回地址；
- `node tools/probe-api-verify.mjs`：测量 GitHub API 主机入口。

发布脚本在 `tools/publish.mjs`，隐私检查、上传、远端逐文件核对会依次执行。它通过 GitHub API 发布，不依赖本机安装 `git`。脚本需要 `GITHUB_TOKEN` 环境变量，或者 DSH 凭据库中的同名引用。

## 许可证

[MIT](LICENSE)
