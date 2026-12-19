/**
 * 连接状态机（纯逻辑，依赖全部注入）——与 DSH、与网络都解耦，因此可以离线单测。
 *
 * 依赖：
 *  - credentials：{ resolve(ref), set(ref, value), unset(ref) }（生产环境就是 ctx.credentials seam）
 *  - engine：{ createTransport, requestDeviceCode, pollForToken, verifyToken, startCallbackFlow, probeHost? }
 *  - logger：{ info, warn }（可选，宿主日志）
 *  - log：{ info, warn, error }（可选，本插件的连接日志；落盘 + 给卡片读）
 *  - config：通过 Config schema 校验后的配置
 *
 * 不变式：
 *  - 令牌只在 host 侧流转，绝不进入返回值 / 日志 / 配置；对外只报「有没有、是谁、什么权限」。
 *  - 同一时刻最多一个进行中的授权；重复 start 会复用现有的一次。
 *  - 写凭据一律走 credentials seam（原子替换 + 热发布由它负责）。
 *  - **预取（armed）不是授权中（pending）**：预取只拿到设备码、不开轮询，卡片照旧显示
 *    「未连接」，用户点「连接」时才认领并开始等授权。这样「点一下立刻弹页面」不需要
 *    等一次网络往返，也不会因为只是打开插件页就占用一个设备码。
 *
 * @module dsh-github-connect/connection
 */

import { randomUUID } from 'node:crypto';

import { normalizeConfig } from './config.js';

const nowMs = () => Date.now();

/**
 * 引擎的 `verifyToken` 把权限报成字符串数组；UI 与日志里用 `a, b` 更顺眼。
 * 传进来是字符串（测试替身）时原样保留。
 */
const scopeText = (scopes) => (Array.isArray(scopes) ? scopes.join(', ') : scopes);

/** 预取码在快过期时提前作废，避免用户点了却拿到一个刚过期的码。 */
const ARMED_MAX_AGE_MS = 15 * 60 * 1000;
const ARMED_STALE_MS = 60 * 1000;
/** 可达性探测的缓存窗口：别每次开卡片都打一遍。 */
const NETWORK_CACHE_MS = 30_000;

/** 从授权地址里取主机与端口（只对 https 有意义）。 */
function probeTargetOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return undefined;
    return { host: parsed.hostname, port: parsed.port === '' ? 443 : Number(parsed.port) };
  } catch {
    return undefined;
  }
}

export function createConnection({ config: rawConfig, credentials, engine, logger, log }) {
  // 任何调用方都能只给一部分配置：这里统一补默认值。
  const config = normalizeConfig(rawConfig);
  const refName = config.refName;
  const warn = (message, ...args) => logger?.warn?.(message, ...args);
  const info = (message, ...args) => logger?.info?.(message, ...args);
  /** 连接日志：可选；缺了也不影响功能（只是没有「事后可查」的那份记录）。 */
  const record = (level, event, message, data) => {
    try {
      log?.[level]?.(event, message, data);
    } catch {
      /* 日志失败不能影响授权 */
    }
  };

  /** GitHub 基地址（协议 + 主机 + 可选端口），用于拼授权/令牌端点。 */
  const githubBase = () => {
    const scheme = config.githubProtocol === 'http' ? 'http' : 'https';
    const port = config.githubPort === 0 || config.githubPort === undefined ? '' : `:${config.githubPort}`;
    return `${scheme}://${config.githubHost}${port}`;
  };

  /**
   * 备用入口必须**按主机**分配：`ipCandidates` 是 github.com 的边缘地址，套到
   * api.github.com 上会得到 301（错 vhost），反过来也一样。api 侧默认只直连。
   */
  const candidatesFor = (host) => {
    if (host === config.githubHost) return config.ipCandidates;
    if (host === config.apiHost) return config.apiIpCandidates;
    return [];
  };

  const transportFor = (host) =>
    engine.createTransport({
      host,
      protocol: config.githubProtocol === 'http' ? 'http:' : 'https:',
      port: config.githubPort === 0 || config.githubPort === undefined ? undefined : config.githubPort,
      ipCandidates: candidatesFor(host),
      preferDirect: config.preferDirect,
      timeoutMs: config.requestTimeoutMs,
    });

  /** 进行中的授权，最多一个。 */
  let pending = null;
  /**
   * 预取的设备码：已经拿到码，但用户还没点「连接」。
   * @type {null | { attempt: string, flow: 'device', userCode: string, verificationUri: string, authorizeUrl: string, deviceCode: string, interval: number, expiresAt: number, createdAt: number }}
   */
  let armed = null;
  /** 最近一次观测到的连接状态。 */
  let observed = { connected: false, verified: false };
  /** 最近一次失败的原因（与 observed 分开存，避免状态刷新把它冲掉）。 */
  let lastError;
  /** 授权页可达性（最近一次探测结果；没有探测能力时保持 undefined）。 */
  let network;
  let networkCheckedAt = 0;
  let networkInFlight;

  const pendingView = () =>
    pending === null
      ? undefined
      : {
          attempt: pending.attempt,
          flow: pending.flow,
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          authorizeUrl: pending.authorizeUrl,
          expiresAt: pending.expiresAt,
        };

  /** 预取码的对外视图：**不含 deviceCode**（那是换令牌的凭据）。 */
  const armedView = () =>
    armed === null || armed.expiresAt - nowMs() <= 0
      ? undefined
      : {
          attempt: armed.attempt,
          flow: armed.flow,
          userCode: armed.userCode,
          verificationUri: armed.verificationUri,
          authorizeUrl: armed.authorizeUrl,
          expiresAt: armed.expiresAt,
        };

  /** 对外的状态视图：观测状态 + 最近一次失败原因 + 进行中的授权 + 预取码 + 可达性。 */
  const view = () => ({ ...observed, error: lastError, pending: pendingView(), armed: armedView(), network });

  /** 决定这次走哪条流程：callback 需要 clientSecret，缺了就退回 device。 */
  function chooseFlow() {
    if (config.flow === 'device') return 'device';
    if (config.flow === 'callback') {
      if (config.clientSecret === '') {
        warn('dsh-github-connect: flow=callback 需要 clientSecret，已回退为设备流');
        return 'device';
      }
      return 'callback';
    }
    return config.clientSecret === '' ? 'device' : 'callback';
  }

  async function readToken() {
    try {
      const resolved = await credentials.resolve(refName);
      return resolved?.value;
    } catch (error) {
      warn('dsh-github-connect: 读取凭据失败：%s', error?.message ?? error);
      return undefined;
    }
  }

  /**
   * 校验结果 → 观测状态。
   *
   * 关键区分：**只有 401/403 才算「令牌失效」**。其它失败（3xx / 5xx / 网络不通）都是
   * 「这次没校验上」，不能把已有令牌的连接状态翻回未连接 —— 本机踩过：一个错 vhost
   * 入口回的 301 让卡片在「已连接」和「未连接」之间来回跳（授权明明成功了）。
   *
   * @param {{ ok: boolean, detail?: string, login?: string, scopes?: string[] }} checked
   * @param {string} [previousLogin] 上一次校验到的身份（这次没校验上时沿用）
   * @param {string} [previousScopes]
   */
  function applyVerification(checked, previousLogin, previousScopes) {
    if (checked.ok === true) {
      lastError = undefined;
      return {
        connected: true,
        verified: true,
        login: checked.login,
        scopes: scopeText(checked.scopes),
        checkedAt: nowMs(),
      };
    }
    // 引擎给的 detail 形如 `HTTP 401`；宽容一点，裸的 401/403 也算（测试替身就常这么写）。
    if (/^(?:HTTP )?(401|403)\b/.test(checked.detail ?? '')) {
      lastError = `令牌已失效（${checked.detail}）：请重新连接，或去 GitHub 撤销这次授权`;
      return { connected: false, verified: false, checkedAt: nowMs() };
    }
    lastError = `令牌在，但这次没能校验（${checked.detail}）`;
    return {
      connected: true,
      verified: false,
      login: previousLogin,
      scopes: previousScopes,
      checkedAt: nowMs(),
    };
  }

  /** 校验当前令牌并记录观测状态。 */
  async function refresh({ silent = false } = {}) {
    const token = await readToken();
    if (token === undefined) {
      observed = { connected: false, verified: false, checkedAt: nowMs() };
      return observed;
    }
    const checked = await engine.verifyToken(transportFor(config.apiHost), token);
    observed = applyVerification(checked, observed.login, observed.scopes);
    if (lastError !== undefined && !silent) warn('dsh-github-connect: %s', lastError);
    return observed;
  }

  /** 写令牌 → 校验身份 → 更新状态。 */
  async function storeToken(token, flow, attempt) {
    await credentials.set(refName, token);
    record('info', 'token.stored', `令牌已写入凭据库（引用 ${refName}，流程 ${flow}）`, { attempt, flow, refName });
    const checked = await engine.verifyToken(transportFor(config.apiHost), token);
    observed = applyVerification(checked);
    if (checked.ok === true) {
      info(
        'dsh-github-connect: 已连接 %s（权限 %s，引用 %s，流程 %s）',
        checked.login,
        scopeText(checked.scopes),
        refName,
        flow,
      );
      record('info', 'connect.ok', `已连接 ${checked.login}（权限 ${scopeText(checked.scopes)}）`, {
        attempt,
        login: checked.login,
        scopes: scopeText(checked.scopes),
        flow,
      });
    } else if (observed.connected === true) {
      // 令牌已经写进凭据库（这是最重要的一步），只是这次没校验上身份。
      info('dsh-github-connect: 令牌已写入 %s（流程 %s），但身份校验未完成：%s', refName, flow, lastError);
      record('warn', 'connect.unverified', `令牌已写入，但身份校验未完成：${lastError}`, { attempt, flow });
    } else {
      warn('dsh-github-connect: 令牌已写入 %s，但已失效：%s', refName, lastError);
      record('error', 'connect.failed', `令牌已写入但已失效：${lastError}`, { attempt, flow });
    }
    return observed;
  }

  /**
   * 探测授权页能不能打开（浏览器视角）。
   *
   * 结果只用于**解释失败**：点了连接没看到页面时，用户能一眼看出是「打开动作失败」
   * 还是「网络到不了 github.com」。不阻塞任何主流程，失败也只记日志。
   *
   * @param {string} url 授权页地址
   * @param {string} attempt 这次的尝试 id
   * @param {{ force?: boolean }} [options]
   */
  async function probeAuthorize(url, attempt, { force = false } = {}) {
    if (typeof engine.probeHost !== 'function') return undefined;
    const target = probeTargetOf(url);
    if (target === undefined) return undefined;
    if (!force && network !== undefined && Date.now() - networkCheckedAt < NETWORK_CACHE_MS) return network;
    if (networkInFlight !== undefined) return networkInFlight;

    networkInFlight = (async () => {
      try {
        const result = await engine.probeHost(target.host, { port: target.port });
        network = { ...result, checkedAt: nowMs() };
        networkCheckedAt = Date.now();
        if (result.ok === true) {
          record('info', 'network.ok', `授权页主机可达（${result.host}，${result.ms}ms，${result.ip ?? '?'}）`, {
            attempt,
            ...network,
          });
        } else {
          record('warn', 'network.fail', `授权页主机不可达：${result.signature} ${result.error ?? ''}`.trim(), {
            attempt,
            ...network,
          });
        }
        return network;
      } catch (error) {
        network = {
          ok: false,
          signature: 'probe-error',
          host: target.host,
          port: target.port,
          ms: 0,
          checkedAt: nowMs(),
          error: `${error?.message ?? error}`,
        };
        networkCheckedAt = Date.now();
        record('warn', 'network.error', `可达性探测异常：${network.error}`, { attempt, ...network });
        return network;
      } finally {
        networkInFlight = undefined;
      }
    })();
    return networkInFlight;
  }

  /** 设备授权：申请设备码，随后在后台轮询换令牌。 */
  async function startDeviceFlow() {
    const attempt = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    record('info', 'arm.begin', '正在向 GitHub 申请设备码', { attempt, flow: 'device', host: config.githubHost });
    try {
      const transport = transportFor(config.githubHost);
      const device = await engine.requestDeviceCode(transport, {
        clientId: config.clientId,
        scope: config.scopes,
      });
      const entry = transport?.describe?.().lastEntry ?? undefined;
      record('info', 'arm.ok', `已取得设备码 ${device.userCode}（${Date.now() - startedAt}ms）`, {
        attempt,
        userCode: device.userCode,
        authorizeUrl: device.authorizeUrl,
        ms: Date.now() - startedAt,
        entry: entry?.label ?? entry?.host,
        expiresIn: device.expiresIn,
      });
      void probeAuthorize(device.authorizeUrl, attempt);

      const controller = new AbortController();
      pending = {
        attempt,
        flow: 'device',
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        authorizeUrl: device.authorizeUrl,
        expiresAt: nowMs() + (device.expiresIn ?? 900) * 1000,
        controller,
      };
      record('info', 'poll.start', `开始等待授权（用户码 ${device.userCode}）`, {
        attempt,
        interval: device.interval,
        expiresIn: device.expiresIn,
      });
      void (async () => {
        try {
          const result = await engine.pollForToken(transport, {
            clientId: config.clientId,
            deviceCode: device.deviceCode,
            intervalSeconds: device.interval,
            expiresInSeconds: device.expiresIn,
            signal: controller.signal,
          });
          if (pending !== null && pending.controller === controller) pending = null;
          if (result.ok === true) {
            await storeToken(result.token, 'device', attempt);
          } else if (result.reason !== 'aborted') {
            observed = { connected: false, checkedAt: nowMs() };
            lastError = `授权未完成：${result.reason}${result.detail === undefined ? '' : ` — ${result.detail}`}`;
            warn('dsh-github-connect: %s', lastError);
            record('warn', 'poll.failed', lastError, { attempt, reason: result.reason, detail: result.detail });
          }
        } catch (error) {
          if (pending !== null && pending.controller === controller) pending = null;
          observed = { connected: false, checkedAt: nowMs() };
          lastError = `授权流程异常：${error?.message ?? String(error)}`;
          warn('dsh-github-connect: %s', lastError);
          record('error', 'poll.error', lastError, { attempt });
        }
      })();
      return pendingView();
    } catch (error) {
      record('error', 'arm.fail', `申请设备码失败：${error?.message ?? error}`, { attempt });
      throw error;
    }
  }

  /**
   * 预取设备码（不开轮询）。
   *
   * 卡片一打开就调它，于是「点连接」时授权 URL 已经在手里 —— 点击处理函数可以
   * **同步**调用 `window.open`（仍在用户手势内），不会再被弹窗拦截。
   * 只在设备流下有意义；回调流没有可预取的码，返回 `flow: 'callback'` 让调用方走 start。
   *
   * @param {{ force?: boolean }} [options] force = 忽略已有的预取码，重新申请
   */
  async function arm({ force = false } = {}) {
    const flow = chooseFlow();
    if (flow !== 'device') return { ok: true, flow, armed: undefined, prestaged: false };
    if (pending !== null) return { ok: true, flow, armed: undefined, prestaged: false, pending: pendingView() };
    if (!force && armed !== null && armed.expiresAt - nowMs() > ARMED_STALE_MS) {
      return { ok: true, flow, armed: armedView(), prestaged: true, reused: true };
    }
    if (armed !== null && armed.expiresAt - nowMs() <= 0) armed = null;

    const attempt = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    try {
      const transport = transportFor(config.githubHost);
      record('info', 'arm.begin', '正在向 GitHub 申请设备码（预取）', { attempt, flow, host: config.githubHost });
      const device = await engine.requestDeviceCode(transport, { clientId: config.clientId, scope: config.scopes });
      armed = {
        attempt,
        flow: 'device',
        userCode: device.userCode,
        verificationUri: device.verificationUri,
        authorizeUrl: device.authorizeUrl,
        deviceCode: device.deviceCode,
        interval: device.interval,
        expiresAt: nowMs() + Math.min((device.expiresIn ?? 900) * 1000, ARMED_MAX_AGE_MS),
        createdAt: nowMs(),
      };
      record('info', 'arm.ok', `已预取设备码 ${device.userCode}（${Date.now() - startedAt}ms）`, {
        attempt,
        userCode: device.userCode,
        authorizeUrl: device.authorizeUrl,
        ms: Date.now() - startedAt,
        expiresIn: device.expiresIn,
      });
      void probeAuthorize(device.authorizeUrl, attempt);
      return { ok: true, flow, armed: armedView(), prestaged: true };
    } catch (error) {
      const detail = error?.message ?? String(error);
      lastError = `无法开始授权：${detail}`;
      warn('dsh-github-connect: %s', lastError);
      record('error', 'arm.fail', `预取设备码失败：${detail}`, { attempt });
      return { ok: false, flow, error: detail };
    }
  }

  /**
   * 认领预取码：把它变成「进行中的授权」并开始轮询。
   *
   * @param {string} [attempt] 卡片手里那份预取码的 attempt（对不上就拒绝，防止认领到别的码）
   */
  function claim(attempt) {
    if (armed === null) return { ok: false, error: '没有预取的设备码（请重新点连接）' };
    if (attempt !== undefined && attempt !== armed.attempt) {
      return { ok: false, error: '预取的设备码已被替换，请重新点连接' };
    }
    if (armed.expiresAt - nowMs() <= 0) {
      armed = null;
      return { ok: false, error: '预取的设备码已过期（请重新点连接）' };
    }
    if (pending !== null) return { ok: true, reused: true, pending: pendingView() };

    const current = armed;
    armed = null;
    const controller = new AbortController();
    pending = {
      attempt: current.attempt,
      flow: 'device',
      userCode: current.userCode,
      verificationUri: current.verificationUri,
      authorizeUrl: current.authorizeUrl,
      expiresAt: current.expiresAt,
      controller,
    };
    record('info', 'poll.start', `用户已点连接，开始等待授权（用户码 ${current.userCode}）`, {
      attempt: current.attempt,
      interval: current.interval,
    });

    void (async () => {
      try {
        const transport = transportFor(config.githubHost);
        const result = await engine.pollForToken(transport, {
          clientId: config.clientId,
          deviceCode: current.deviceCode,
          intervalSeconds: current.interval,
          expiresInSeconds: Math.max(1, Math.round((current.expiresAt - nowMs()) / 1000)),
          signal: controller.signal,
        });
        if (pending !== null && pending.controller === controller) pending = null;
        if (result.ok === true) {
          await storeToken(result.token, 'device', current.attempt);
        } else if (result.reason !== 'aborted') {
          observed = { connected: false, checkedAt: nowMs() };
          lastError = `授权未完成：${result.reason}${result.detail === undefined ? '' : ` — ${result.detail}`}`;
          warn('dsh-github-connect: %s', lastError);
          record('warn', 'poll.failed', lastError, { attempt: current.attempt, reason: result.reason, detail: result.detail });
        }
      } catch (error) {
        if (pending !== null && pending.controller === controller) pending = null;
        observed = { connected: false, checkedAt: nowMs() };
        lastError = `授权流程异常：${error?.message ?? String(error)}`;
        warn('dsh-github-connect: %s', lastError);
        record('error', 'poll.error', lastError, { attempt: current.attempt });
      }
    })();

    return { ok: true, pending: pendingView() };
  }

  /**
   * 本地回调授权（零输入）。
   *
   * 时序要点：`server.listen()` 的绑定是异步的，所以引擎的 `onWaiting` 必然发生在第一个
   * `await` 之后——不可能在同一 tick 里知道真实端口。而授权 URL 里的 redirect_uri 一旦
   * 用错端口，GitHub 就会把授权码回调到没人监听的地方。所以这里把「服务已就绪」显式化成
   * promise，让 `start()` 等到真实地址再返回，而不是「先返回、稍后再改」。
   *
   * @returns `{ waiting }`：拿到授权地址时 resolve 出 pending 视图；
   *   流程提前失败时 resolve 出 undefined（避免调用方永远挂住）。
   */
  function beginCallbackFlow() {
    const attempt = randomUUID().slice(0, 8);
    const controller = new AbortController();
    let settleWaiting;
    const waiting = new Promise((resolve) => {
      settleWaiting = resolve;
    });

    record('info', 'callback.begin', '正在启动本地回调服务（零输入授权）', { attempt });
    void (async () => {
      try {
        const result = await engine.startCallbackFlow({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          scope: config.scopes,
          preferredPort: config.callbackPort,
          authorizationEndpoint: `${githubBase()}/login/oauth/authorize`,
          tokenEndpoint: `${githubBase()}/login/oauth/access_token`,
          transport: transportFor(config.githubHost),
          signal: controller.signal,
          onWaiting: ({ authorizeUrl, expiresAt }) => {
            pending = {
              attempt,
              flow: 'callback',
              userCode: '',
              verificationUri: `${githubBase()}/login/device`,
              authorizeUrl,
              expiresAt: expiresAt ?? nowMs() + 300_000,
              controller,
            };
            record('info', 'callback.ready', '本地回调服务已就绪，等待浏览器回调', { attempt, authorizeUrl });
            void probeAuthorize(authorizeUrl, attempt);
            settleWaiting(pendingView());
          },
        });
        if (pending !== null && pending.controller === controller) pending = null;
        if (result.ok === true) {
          settleWaiting(undefined);
          await storeToken(result.token, 'callback', attempt);
          return;
        }
        if (result.reason !== 'aborted') {
          observed = { connected: false, checkedAt: nowMs() };
          lastError = `授权未完成：${result.reason}${result.detail === undefined ? '' : ` — ${result.detail}`}`;
          warn('dsh-github-connect: %s', lastError);
          record('warn', 'callback.failed', lastError, { attempt, reason: result.reason, detail: result.detail });
        }
        settleWaiting(undefined);
      } catch (error) {
        observed = { connected: false, checkedAt: nowMs() };
        lastError = `授权流程异常：${error?.message ?? String(error)}`;
        warn('dsh-github-connect: %s', lastError);
        record('error', 'callback.error', lastError, { attempt });
        settleWaiting(undefined);
      }
    })();

    return { waiting };
  }

  return {
    /** 对外可 JSON 序列化的配置摘要；secret 只报「有没有」。 */
    configSummary: () => ({
      refName,
      scopes: config.scopes,
      flow: config.flow,
      effectiveFlow: chooseFlow(),
      clientId: config.clientId,
      hasClientSecret: config.clientSecret !== '',
      githubHost: config.githubHost,
      githubProtocol: config.githubProtocol,
      githubPort: config.githubPort,
      apiHost: config.apiHost,
      callbackPort: config.callbackPort,
      ipCandidates: config.ipCandidates,
      apiIpCandidates: config.apiIpCandidates,
      preferDirect: config.preferDirect,
    }),

    /** 连接状态 + 进行中的授权（若有）。会联网校验令牌。 */
    status: async () => {
      await refresh({ silent: true });
      return view();
    },

    /**
     * 只读最近一次观测结果，不联网、不发请求。
     * 卡片轮询用它（每秒级轮询不该反复打 api.github.com）。
     */
    peek: () => view(),

    /** 预取设备码（点连接之前先把码拿到手）。 */
    arm,

    /** 认领预取码并开始等授权。 */
    claim,

    /** 开始一次授权；已有进行中的授权时复用它。 */
    start: async () => {
      if (pending !== null) return { ok: true, reused: true, pending: pendingView() };
      const flow = chooseFlow();
      // 有预取码就复用它：卡片刚刚就是拿这个码去打开的授权页，换一个新的会让用户
      // 在浏览器里确认的是一个已经作废的码。
      if (flow === 'device' && armed !== null && armed.expiresAt - nowMs() > 0) {
        const claimed = claim();
        if (claimed.ok === true) return { ok: true, flow, reused: false, pending: claimed.pending };
      }
      try {
        if (flow === 'callback') {
          const { waiting } = beginCallbackFlow();
          // 等本地服务真正监听成功：redirect_uri 里的端口必须一次就对。
          const info = await waiting;
          if (info === undefined) {
            return { ok: false, flow, error: lastError ?? '本地回调服务未能启动' };
          }
          return { ok: true, flow, pending: info };
        }
        return { ok: true, flow, pending: await startDeviceFlow() };
      } catch (error) {
        const detail = error?.message ?? String(error);
        // 开授权失败不等于「已断开」：凭据可能还在，别把观测状态冲掉。
        lastError = `无法开始授权：${detail}`;
        warn('dsh-github-connect: %s', lastError);
        return { ok: false, error: detail };
      }
    },

    /** 取消进行中的授权（同时中止轮询与本地回调服务），并丢掉预取码。 */
    cancel: () => {
      const had = pending !== null || armed !== null;
      pending?.controller?.abort();
      pending = null;
      armed = null;
      record('info', 'cancel', had ? '已取消进行中的授权' : '没有进行中的授权可取消');
      return { ok: true, cancelled: had };
    },

    /** 重新校验令牌、刷新身份信息。 */
    refresh: async () => {
      await refresh();
      return view();
    },

    /** 主动探测授权页可达性（卡片上的「重新检测」按钮用）。 */
    probeNetwork: async (url) => {
      const target = url ?? pendingView()?.authorizeUrl ?? armedView()?.authorizeUrl ?? `${githubBase()}/login/device`;
      networkCheckedAt = 0;
      return probeAuthorize(target, pending?.attempt ?? armed?.attempt ?? 'manual', { force: true });
    },

    /** 断开：删除凭据引用。 */
    disconnect: async () => {
      pending?.controller?.abort();
      pending = null;
      armed = null;
      try {
        await credentials.unset(refName);
      } catch (error) {
        record('error', 'disconnect.fail', `删除凭据失败：${error?.message ?? error}`);
        return { ok: false, error: error?.message ?? String(error) };
      }
      observed = { connected: false, verified: false, checkedAt: nowMs() };
      lastError = undefined;
      record('info', 'disconnect.ok', `已删除凭据引用 ${refName}`);
      return { ok: true };
    },

    /** 插件加载后调用：已有令牌就顺手校验身份（失败只记日志）。 */
    warmup: async () => {
      try {
        await refresh();
      } catch (error) {
        warn('dsh-github-connect: 初始状态检查失败：%s', error?.message ?? error);
      }
      record('info', 'warmup', observed.connected === true ? `启动时已连接 ${observed.login ?? ''}`.trim() : '启动时未连接', {
        connected: observed.connected,
        login: observed.login,
      });
      return view();
    },

    /** 插件卸载时调用。 */
    dispose: () => {
      pending?.controller?.abort();
      pending = null;
      armed = null;
    },
  };
}
