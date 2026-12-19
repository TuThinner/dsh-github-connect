# dsh-github-connect

Connect GitHub from DeepSeek Harness (DSH) with browser authorization. The token stays in the DSH credential store, and other plugins and tools can use it through a credential reference. The plugin does not store GitHub data itself.

## Quick start

1. Open **Plugins → Installed plugins → GitHub connection**.
2. Click **Connect GitHub**. DSH opens GitHub's authorization page in your default browser and copies the user code to the clipboard.
3. Confirm the code on GitHub and click **Authorize**. If the field is empty, press `Ctrl+V`.
4. Return to DSH. The status changes to **Connected** automatically.

### What the page offers

| State | Available actions |
| --- | --- |
| Not connected | Click **Connect GitHub**; use **Refresh status** to read the status again. |
| Waiting for authorization | Copy the one-time code or click **Open again** to reopen the authorization page. Click **Cancel** to end this attempt. |
| Connected | See the account and scopes; click **Re-authorize** for a new authorization, or **Disconnect** to remove the local credential. |

**Guide** on the card opens this document. **Troubleshoot** is collapsed by default and contains the connection log, flow details, and current network reachability.

If no authorization page appears, click **Open again**. If your browser cannot reach GitHub at all, try a network or browser that can; see [Troubleshooting network access](#troubleshooting-network-access).

To revoke access completely, first click **Disconnect** on the card, then remove the **GitHub CLI** authorization and its token in GitHub **Settings → Applications**.

## Install

Requires DSH `>=0.2.1-0 <0.3.0` and Node `^22.19.0 || >=24.0.0`.

### From the DSH Plugins page

In **Plugins → Add plugin**, select this repository directory (or its Git URL) and follow the dialog to install and enable it. Restart DSH so the bundle joins the plugin tree.

### With the installer in this repository

```powershell
git clone <repository URL>
cd dsh-github-connect
node install.mjs --profile "<profile directory>"
```

- Without `--profile`, the installer uses `<DSH_HOME>/profiles/desktop`.
- It copies the plugin files, writes the dependency and bundle list into the profile, and backs up the previous `package.json`; it does not need network access.
- On Windows you can double-click `安装.cmd` instead.
- Uninstall with `node install.mjs --uninstall --profile "<profile directory>"`, or double-click `卸载.cmd`.
- Restart DSH after installing or uninstalling.

## Permissions and privacy

- The default OAuth scopes are `repo read:org`. Change them with `scopes` in the plugin row configuration. These scopes are requested for plugins and tools that use GitHub later; this plugin itself reads only connection status, the account name, and the scope list.
- The default credential reference is `GITHUB_TOKEN`. The token value is stored only in the DSH user credential store through `ctx.credentials`; it never appears in the card, command output, connection log, or error text.
- Connection logs are written locally to `<DSH_HOME>/logs/dsh-github-connect/connect-YYYY-MM-DD.jsonl` and kept for 14 days.
- This repository contains no tokens, `.credentials.yaml`, account connection details, personal paths, runtime logs, or local profile data.
- Privacy is scanned once before publishing and again after publishing; see [Development and verification](#development-and-verification).

## Configuration

Configuration belongs in the profile bundle patch or the plugin row. For example:

```yaml
- insert:
    - id: dsh-github-connect
      name: dsh-github-connect
      config:
        refName: GITHUB_TOKEN
        scopes: repo read:org
        flow: auto
```

| Key | Default | Meaning |
| --- | --- | --- |
| `refName` | `GITHUB_TOKEN` | Credential reference in the DSH credential store. |
| `scopes` | `repo read:org` | OAuth scopes requested from GitHub. |
| `flow` | `auto` | `auto` tries the device flow and falls back to the local callback; can be fixed to `device` or `callback`. |
| `clientId` | GitHub CLI's public device-flow ID | Override it when using your own OAuth App. |
| `clientSecret` | empty | Needed only for part of the callback flow; never commit it. |
| `githubHost` / `githubProtocol` / `githubPort` | `github.com` / `https` / `0` | GitHub Enterprise host settings. |
| `apiHost` | `api.github.com` | API host used to verify the token. |
| `ipCandidates` / `apiIpCandidates` | built-in list / empty | IP candidates for the two hosts on unusual networks. |
| `preferDirect` | `true` | Try a direct connection before the IP candidates. |
| `callbackPort` | `8919` | Preferred loopback port for the local callback flow. |
| `requestTimeoutMs` | `20000` | Timeout for one request. |

## Other entry points

### Slash commands

Clients without a browser UI can use:

| Command | Purpose |
| --- | --- |
| `/github-connect` | Request a device code and wait for authorization. |
| `/github-status` | Show the current account, scopes, and credential reference. |
| `/github-disconnect` | Remove the local credential reference. |

### Host service

```js
ctx.inject(['githubConnect'], (ctx) => {
  const status = await ctx.githubConnect.status();
  const cached = ctx.githubConnect.peek();
});
```

`githubConnect` provides `status`, `peek`, `arm`, `claim`, `start`, `cancel`, `refresh`, `probeNetwork`, `disconnect`, `configSummary`, and `logPath`. The token value is not exposed through this service.

## Troubleshooting network access

Some networks resolve `github.com` to an unreachable address. When requesting a device code the plugin tries a direct connection first, then races the `ipCandidates`. IP attempts keep `github.com` as the TLS SNI and `Host`, so certificates are still verified for the hostname. A working entry is remembered for the current process.

These candidates apply only to host-side requests. The browser still resolves GitHub through the system DNS. If the authorization page will not load, use a network or browser that can reach GitHub. **Troubleshoot** on the card shows whether the authorization host is reachable and whether the host handed the page to the system browser.

To re-measure candidates, see [Development and verification](#development-and-verification).

## Development and verification

The plugin has two halves:

- `lib/index.js` and the rest of `lib/*` form the host half, using Node built-ins and the DSH `credentials`, `webServer`, and `commands` services.
- `lib/client.js` is the browser half. It uses the DSH module loader and the `plugins.bundle.config` slot (key: the package name `dsh-github-connect`).

```powershell
# Offline tests (no network, no personal credentials)
node --test --test-isolation=none test/apply.test.mjs test/client.test.mjs `
  test/config.test.mjs test/connection.test.mjs test/e2e.test.mjs `
  test/log.test.mjs test/oauth.test.mjs test/opener.test.mjs test/routes.test.mjs

# After editing the README, sync the Chinese and English text into the in-page guide
node tools/embed-readme.mjs

# Confirm the README and the in-page copy match
node tools/embed-readme.mjs --check

# Pre-publish check, including the test-fixture allowlist and environment rules
node tools/check-privacy.mjs
```

Network probes (they make real requests; run only when diagnosing a network):

- `node tools/probe-device-code.mjs`: measure the device-code entries;
- `node tools/probe-doh.mjs`: inspect DoH answers and returned addresses;
- `node tools/probe-api-verify.mjs`: measure the GitHub API host entries.

The publish script is `tools/publish.mjs`. It runs the privacy check, uploads through the GitHub API, and reconciles every remote file. It does not need local `git`. It reads `GITHUB_TOKEN` from the environment or the same reference in the DSH credential store.

## License

[MIT](LICENSE)
