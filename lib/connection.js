/**
 * 连接状态机（纯逻辑，依赖全部注入）——与 DSH、与网络都解耦，因此可以离线单测。
 *
 * 依赖：
 *  - credentials：{ resolve(ref), set(ref, value), unset(ref) }（生产环境就是 ctx.credentials seam）
 *  - engine：{ createTransport, requestDeviceCode, pollForToken, verifyToken, startCallbackFlow }
 *  - logger：{ info, warn }（可选）
 *  - config：通过 Config schema 校验后的配置
 *
 * 不变式：
 *  - 令牌只在 host 侧流转，绝不进入返回值 / 日志 / 配置；对外只报「有没有、是谁、什么权限」。
 *  - 同一时刻最多一个进行中的授权；重复 start 会复用现有的一次。
 *  - 写凭据一律走 credentials seam（原子替换 + 热发布由它负责）。
 *
 * @module dsh-github-connect/connection
 */

import { normalizeConfig } from './config.js';

const nowMs = () => Date.now();

/**
 * 引擎的 `verifyToken` 把权限报成字符串数组；UI 与日志里用 `a, b` 更顺眼。
 * 传进来是字符串（测试替身）时原样保留。
 */
const scopeText = (scopes) => (Array.isArray(scopes) ? scopes.join(', ') : scopes);

export function createConnection({ config: rawConfig, credentials, engine, logger }) {
  // 任何调用方都能只给一部分配置：这里统一补默认值。
  const config = normalizeConfig(rawConfig);
  const refName = config.refName;
  const warn = (message, ...args) => logger?.warn?.(message, ...args);
  const info = (message, ...args) => logger?.info?.(message, ...args);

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
  /** 最近一次观测到的连接状态。 */
  let observed = { connected: false, verified: false };
  /** 最近一次失败的原因（与 observed 分开存，避免状态刷新把它冲掉）。 */
  let lastError;

  const pendingView = () =>
    pending === null
      ? undefined
      : {
          flow: pending.flow,
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          authorizeUrl: pending.authorizeUrl,
          expiresAt: pending.expiresAt,
        };

  /** 对外的状态视图：观测状态 + 最近一次失败原因 + 进行中的授权。 */
  const view = () => ({ ...observed, error: lastError, pending: pendingView() });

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
   * 「这次没校验上」，不能把已有令牌的连接状态翻回未连接 —— 本机踩过：一个错 vhost 入口
   * 回的 301 让卡片在「已连接」和「未连接」之间来回跳（授权明明成功了）。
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
  async function storeToken(token, flow) {
    await credentials.set(refName, token);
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
    } else if (observed.connected === true) {
      // 令牌已经写进凭据库（这是最重要的一步），只是这次没校验上身份。
      info('dsh-github-connect: 令牌已写入 %s（流程 %s），但身份校验未完成：%s', refName, flow, lastError);
    } else {
      warn('dsh-github-connect: 令牌已写入 %s，但已失效：%s', refName, lastError);
    }
    return observed;
  }

  /** 设备授权：申请设备码，随后在后台轮询换令牌。 */
  async function startDeviceFlow() {
    const transport = transportFor(config.githubHost);
    const device = await engine.requestDeviceCode(transport, {
      clientId: config.clientId,
      scope: config.scopes,
    });
    const controller = new AbortController();
    pending = {
      flow: 'device',
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      authorizeUrl: device.authorizeUrl,
      expiresAt: nowMs() + (device.expiresIn ?? 900) * 1000,
      controller,
    };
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
          await storeToken(result.token, 'device');
        } else if (result.reason !== 'aborted') {
          observed = { connected: false, checkedAt: nowMs() };
          lastError = `授权未完成：${result.reason}${result.detail === undefined ? '' : ` — ${result.detail}`}`;
          warn('dsh-github-connect: %s', lastError);
        }
      } catch (error) {
        if (pending !== null && pending.controller === controller) pending = null;
        observed = { connected: false, checkedAt: nowMs() };
        lastError = `授权流程异常：${error?.message ?? String(error)}`;
        warn('dsh-github-connect: %s', lastError);
      }
    })();
    return pendingView();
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
    const controller = new AbortController();
    let settleWaiting;
    const waiting = new Promise((resolve) => {
      settleWaiting = resolve;
    });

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
              flow: 'callback',
              userCode: '',
              verificationUri: `${githubBase()}/login/device`,
              authorizeUrl,
              expiresAt: expiresAt ?? nowMs() + 300_000,
              controller,
            };
            settleWaiting(pendingView());
          },
        });
        if (pending !== null && pending.controller === controller) pending = null;
        if (result.ok === true) {
          settleWaiting(undefined);
          await storeToken(result.token, 'callback');
          return;
        }
        if (result.reason !== 'aborted') {
          observed = { connected: false, checkedAt: nowMs() };
          lastError = `授权未完成：${result.reason}${result.detail === undefined ? '' : ` — ${result.detail}`}`;
          warn('dsh-github-connect: %s', lastError);
        }
        settleWaiting(undefined);
      } catch (error) {
        observed = { connected: false, checkedAt: nowMs() };
        lastError = `授权流程异常：${error?.message ?? String(error)}`;
        warn('dsh-github-connect: %s', lastError);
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

    /** 开始一次授权；已有进行中的授权时复用它。 */
    start: async () => {
      if (pending !== null) return { ok: true, reused: true, pending: pendingView() };
      const flow = chooseFlow();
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

    /** 取消进行中的授权（同时中止轮询与本地回调服务）。 */
    cancel: () => {
      const had = pending !== null;
      pending?.controller?.abort();
      pending = null;
      return { ok: true, cancelled: had };
    },

    /** 重新校验令牌、刷新身份信息。 */
    refresh: async () => {
      await refresh();
      return view();
    },

    /** 断开：删除凭据引用。 */
    disconnect: async () => {
      pending?.controller?.abort();
      pending = null;
      try {
        await credentials.unset(refName);
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
      observed = { connected: false, verified: false, checkedAt: nowMs() };
      lastError = undefined;
      return { ok: true };
    },

    /** 插件加载后调用：已有令牌就顺手校验身份（失败只记日志）。 */
    warmup: async () => {
      try {
        await refresh();
      } catch (error) {
        warn('dsh-github-connect: 初始状态检查失败：%s', error?.message ?? error);
      }
      return view();
    },

    /** 插件卸载时调用。 */
    dispose: () => {
      pending?.controller?.abort();
      pending = null;
    },
  };
}
