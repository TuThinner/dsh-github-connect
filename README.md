# dsh-github-connect

A DSH plugin that owns the whole "connect GitHub by authorizing in the browser" workflow: a card in the Plugins page, slash commands for every other client, and a `githubConnect` host service — with **no external scripts and no pasted tokens**.

The load-bearing invariant: **the token never leaves the host half.** The card, the commands, the logs and the error strings only ever carry "connected? which account? which scopes?". The value lives in the DSH credential store under a reference name (default `GITHUB_TOKEN`).

- **Card** — click *Connect GitHub*: the authorization page opens with the user code already in the URL, the code goes to the clipboard, one click on *Authorize* and the token is stored; the card flips to `Connected · <login>`.
- **Commands** — `/github-connect`, `/github-status`, `/github-disconnect`: the same state machine for TUI / headless clients.
- **Service** — `status() / peek() / start() / cancel() / refresh() / disconnect() / configSummary()` for other plugins.

## Install

```powershell
node install.mjs                     # into %DSH_HOME%\profiles\desktop (default)
node install.mjs --profile <dir>     # another profile / another client's profile
node install.mjs --dry-run           # print only
node install.mjs --uninstall         # remove dependency + bundle entry + copied payload
```

Offline and idempotent: it copies the payload to `<profile>\local-plugins\dsh-github-connect`, registers a `file:` dependency and the bundle name in `<profile>\package.json`, links `<profile>\node_modules\dsh-github-connect` to that copy, and backs the manifest up under `backup\`. **Restart the client afterwards** — bundle layers compose at startup. (`安装.cmd` / `卸载.cmd` are double-click shells for the same two commands.)

For a published release, the normal route works too: `pnpm add dsh-github-connect --save-exact` plus appending the name to that profile's `dsh.profile.bundles`.

## Usage

Open the Plugins page → **GitHub connection** (id `dsh-github-connect`; it coexists with the `dsh-github` card). The summary line shows the state; expand it and press *Connect GitHub*. The user code stays visible with a countdown, plus *Copy code / Copy link / Open page / Cancel*. Once connected: account, scopes, credential ref, *Re-authorize*, *Disconnect*.

Why a user code at all: GitHub's device-code response only carries `device_code / user_code / verification_uri / expires_in / interval` — there is no `verification_uri_complete` — so the code can only be prefilled as `?user_code=`. For a **zero-typing** flow, register your own OAuth App (callback `http://127.0.0.1:8919/callback`), set `clientId` + `clientSecret` and `flow: callback`: the plugin then runs a loopback callback server and the browser hands the code straight back.

## Configuration

Row config (bundle patch or profile overrides; the row is replaced whole, never deep-merged):

```yaml
- insert:
    - id: dsh-github-connect
      name: dsh-github-connect
      config:
        refName: GITHUB_TOKEN
        flow: auto
```

`refName` (`GITHUB_TOKEN`), `scopes` (`repo read:org`), `flow` (`auto` | `device` | `callback`), `clientId` (GitHub CLI's public device-flow id by default), `clientSecret` (empty), `githubHost` / `githubProtocol` / `githubPort` / `apiHost` (GitHub Enterprise), `ipCandidates` (fallback entry points for the **github.com** host, see below), `apiIpCandidates` (fallback entries for the **api host**, empty by default — the two hosts need separate lists, because sending a github.com edge address with `api.github.com` as SNI just earns a `301`), `preferDirect` (`true`), `callbackPort` (`8919`), `requestTimeoutMs` (`20000`).

There is no schema, so invalid values are folded into the defaults rather than failing the load; the rules live in `lib/config.js#normalizeConfig`.

## Networks where github.com is blackholed

The transport tries a direct DNS connection first (`preferDirect: true`) and only falls back to `ipCandidates` on *connection-class* failures (timeout / ECONNRESET / ENOTFOUND / EAI_AGAIN / ECONNREFUSED) — HTTP status codes are returned untouched. When switching to an IP it keeps TLS SNI and the `Host` header at `github.com`, so the certificate is still validated by name.

The fallback entries are **raced concurrently**, not tried in order: the first **2xx** wins and the other in-flight connections are aborted; if nothing answers 2xx the first response is returned (status codes stay the caller's business); if everything fails you get a structured failure list in `describe().attempts`. That is not gold-plating — GitHub has edge nodes that accept a TCP connection but answer **404/400** for the requested hostname, and a sequential retry gets **pre-empted by them**, so a working entry further down the list was never reached (the user just saw "failed to request a device code"). The transport also **remembers the entry that worked** for the rest of the process, keyed by endpoint — only entries that actually answered **2xx** are remembered, and an entry that later answers **3xx** is skipped instead of short-circuiting the chain (a poisoned memo used to pin verification to a wrong-vhost `301` forever: see the verification notes below).

Availability drifts (measured: only `140.82.121.3` returned a device code late on 2026-10-30; the next day it was `140.82.112.3`), so the default list carries ~10 candidates and lets the race pick. DoH was evaluated too: AliDNS and Tencent DoH both resolve `github.com`, but the addresses they returned were equally unreachable, so DoH alone cannot fix this. Re-measure with `node tools/probe-device-code.mjs` (per-entry) or `node tools/probe-doh.mjs` (DoH plus its addresses), then put the working entries into the row's `ipCandidates`. Set `preferDirect: false` to skip the direct attempt entirely.

## Data channel and security

The host registers same-origin HTTP endpoints through the official `ctx.webServer.register({kind:'exact', path, handler})` (`dsh-client-hmr`, `dsh-client-modules` and `dsh-host-open-in-app` use the same API); the card calls them with `fetch`. Custom host↔client RPC was deliberately avoided: it requires Typert descriptors produced by a generator that does not ship with the runtime (see `research/client-plugin-api.md`).

`GET /dsh-github-connect/{status,peek,selfcheck}`, `POST /dsh-github-connect/{start,cancel,refresh,disconnect}` — all require the `x-dsh-github-connect: 1` header and a same-site `Origin`, so cross-origin simple requests are preflighted and blocked (403). Same-site means **any loopback spelling on the server's own port** (`127.0.0.1` / `localhost` / `[::1]`): `getOrigin()` reports the bound address, yet users may well open the client as `http://localhost:<port>`, and comparing the string exactly made every button 403 (state looked fine, actions silently failed). Endpoints bind to loopback only and never return the token.

`/selfcheck` exists to answer "which build is actually running out there?". The shell's session token is unavailable (`/` and `/plugins` are 401 without it), so the card could previously only be eyeballed. This endpoint needs no session token, exists as soon as the plugin's row loads (**being able to answer proves the row is live**), and reports the path, byte size and **sha256** of the card module in the client module graph plus a `features` build marker — compare it with the workspace source to prove the card about to be rendered is the reviewed one.

Credentials always go through `ctx.credentials.set/unset`, never a hand-written `.credentials.yaml`: the store only hot-publishes on an atomic replace (temp file + rename), which is how a whole class of "connected but no token" bugs was fixed.

## Compatibility notes

- **No third-party and no `@deepseek-ai/*` imports.** Bare-name resolution for host plugin modules is not guaranteed from an arbitrary plugin directory (plain Node fails with `Cannot find package '@deepseek-ai/schemastery'` when importing another plugin from a profile), so the plugin only uses Node built-ins and cordis-provided services. Trade-off: no schema-generated settings form — the card is the UI — hence `normalizeConfig`.
- **The browser half is a classic script** (`window.__ModuleLoader__.load({id, factory})`, lazy-CJS), not ESM, and needs **no bundler**: it only `require`s names from the runtime's frozen seed table (`react`, `react/jsx-runtime`, `@deepseek-ai/dsh-client-ui-primitives`, …).
- `engines.dsh: ">=0.2.1-0 <0.3.0"`, `dsh.manifestVersion: 1`, `dsh.client.platform: web`. Clients without a web server still load the plugin; the slash commands carry the functionality.

## Verification

```powershell
node tools\verify-all.mjs            # one command: offline suite + install footprint/composition + live-host endpoints
node tools\verify-all.mjs --offline  # skip the real-network step
node tools\verify-install-cycle.mjs  # really uninstalls and reinstalls, asserting a clean rollback
```

```powershell
$env:NODE_OPTIONS=""
node --test --test-isolation=none test/apply.test.mjs test/client.test.mjs test/config.test.mjs test/connection.test.mjs test/e2e.test.mjs test/oauth.test.mjs test/routes.test.mjs
node tools\verify-installed.mjs     # after install, before restart: footprint + composition + service availability
cd tools; node boot-probe.mjs       # boots the real host composition in plain Node (DSH_HOME redirected)
                                    # and PHASE D drives the plugin's own endpoints (25 checks), including a real device code
node tools\check-live-client.mjs    # recommended after a restart: talks to the *running* client — endpoints,
                                    # client module graph, served bundle vs source byte-for-byte, /selfcheck
```

`check-live-client.mjs` answers "is the card the client is about to render the reviewed one?" against the live app: the host appends `;\n//# sourceMappingURL=…&rev=…\n` (~75 bytes) to the source before serving it, so the script asserts `served === source + wrapper` rather than comparing raw hashes (and cross-checks `/selfcheck`'s sha256, which is computed from the file on disk). A `rev` that does not change with file content means the browser can hold a stale bundle: hard-refresh, or restart, then re-run the check.

`verify-install-cycle.mjs` uninstalls for real, then asserts the dependency and bundle entry are gone, the payload and junction are removed, and the profile manifest is **field-for-field identical to the pre-install backup** (which also catches "uninstall took another plugin with it"); after reinstalling it checks the payload against the source **file by file by hash**. Last run: `install / uninstall / rollback: all passed ✔`.

### Keeping personal configuration out of the plugin — and out of the repo

Three pieces make this checkable instead of a promise:

```powershell
node tools\check-privacy.mjs --payload-only                     # the payload that lands in a profile: must be clean
node tools\check-privacy.mjs --forbid "<your-login>"            # the whole publish set, plus your own forbidden strings
node tools\publish.mjs --forbid "<your-login>"                  # pushes (private by default) — refuses to push if the check fails
node tools\verify-published.mjs --forbid "<your-login>"         # downloads the repo back and verifies it standalone
```

`tools/publish-set.mjs` is the **single source of truth** for what gets published — the scanner and the uploader share it, so the set they look at cannot drift apart. `check-privacy.mjs` flags secret shapes (`gho_`/`ghp_`/`github_pat_`/`sk-`…, with an exact allowlist for the deliberate test fixtures) and environment leaks (Windows absolute paths, `/home/<user>`, plus anything passed via `--forbid`). `publish.mjs` runs that check first and stops if it fails.

Contract: `lib/` + `package.json` + `cordis.patch.yml` + `install.mjs` **is the install payload and must be absolutely clean**; `test/`, `tools/` and the docs are development surface and may contain deliberate fakes — but never a real secret and never a local path. Test fixtures use the neutral login `octocat`.

`publish.mjs` uses the Git Data API (blob → tree → commit → ref) for a single commit, needs no local `git`, and keeps the token in memory only (from `GITHUB_TOKEN` or `<DSH_HOME>\.credentials.yaml`; it is never printed). After pushing it reconciles every blob sha GitHub reports against the locally computed `sha1("blob <len>\0" + content)`. `verify-published.mjs` then downloads the archive and, in an isolated directory, runs the full test suite, re-runs the privacy scan **on the remote bytes**, and installs/uninstalls into a throwaway profile. Last run: `publish verification: all passed ✔` (104/104, clean privacy, clean install/uninstall).

104 offline tests: engine 32, card rendering 21 (including 4 bridge tests that wire the **real** `routeTable` into the card's own `fetch`, faking only GitHub itself — so a field-name drift between card and host can no longer pass both sides), state machine 19, endpoints 13, config 9, host apply 6, real-engine end-to-end 4. `--test-isolation=none` is required on this machine: the sandbox forbids piped child stdio, so the default multi-process test runner dies with `spawn EPERM`.

`test/client.test.mjs` deserves a note: the card can only really be seen in a browser, so that file loads `lib/client.js` as a **real module** (through `window.__ModuleLoader__.load`, with `require` restricted to the frozen seed table) under a tiny React stand-in plus fake fetch/timers/clipboard, then mounts every state, clicks every button and fires every timer. It catches things static review cannot — e.g. "the detail page mounts both a summary and a page instance, so one authorization opened two tabs".

Last recorded run: all 104 offline tests green; `phase D: all passed ✔` (25 checks) with `POST /start` obtaining a real device code through the racing fallback, the served card file declaring the same version as `package.json`, and `/selfcheck` reporting a card-module sha256 byte-identical to the workspace source (`4b8e586bda23…`, 17092 bytes) — i.e. the card the client is about to render is the reviewed one. The card footer shows `dsh-github-connect v0.1.0`, so a glance at the GUI tells you which build you are looking at.

```powershell
node tools\verify-live-state.mjs --home "<DSH 安装目录>"   # real engine + real credential, no writes
```

`verify-live-state.mjs` drives the connection state machine against real GitHub with the credential already in the store (it never writes or prints it) and asserts that `warmup` plus three consecutive `status()` calls keep reporting **connected and verified** — the regression for the field bug where a successful authorization flipped back to "not connected" as soon as the card was reopened. Root cause: verification ran through an IP-fallback entry belonging to the *other* host, which answers `301` (wrong vhost); the old refresh treated "could not verify" as "disconnected". Four fixes: per-host fallback lists (`apiIpCandidates`, empty by default so the API host goes direct), only 2xx entries are remembered as the winner, a remembered entry answering 3xx no longer short-circuits the chain, and only 401/403 count as an invalid token while other failures keep `connected: true` with `verified: false` plus the reason. `tools/probe-api-verify.mjs` measures the API host entry by entry (`140.82.121.3` and friends answer 301 for it; `.5`/`.6` of 112/113/114 and `121.6` answer 200).

## Known limits

The card still needs one human confirmation inside a real client (host row, service, endpoints and the client module graph are all verified in a real host composition, and the card has 21 offline render tests, but "see the card, click, watch the browser open" is a human step). Entry availability drifts — the race plus the remembered winner turns that into a self-healing problem, but the candidate pool itself can still go stale; re-measure with `tools/probe-device-code.mjs`. Device flow still needs one user-code confirmation — GitHub does not return `verification_uri_complete`. There is no auto-generated settings form, by design. The older standalone scripts under `work\github-plugin\` are superseded by this plugin and kept only as history.
