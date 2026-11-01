/**
 * dsh-github-connect —— GitHub 授权引擎。
 *
 * 设计约束：
 *  - 纯 Node core（`node:http` / `node:https` / `node:crypto`），零外部依赖，ESM；
 *  - 绝不 `process.exit`、绝不 `console.log`；需要输出时用可选的 `log(message, meta)` 回调；
 *  - **令牌明文永不进日志、永不进错误信息**：所有对外可见的文本都过 {@link scrubSecrets}，
 *    需要提及时只用 {@link maskSecret}（前几位 + 长度）；
 *  - 网络失败返回结构化结果（不抛），把「直连 / 备用 IP」的真实入口记进 `describe()`。
 *
 * 两条授权路径：
 *  1. 设备流（`requestDeviceCode` + `pollForToken`）：无需 client secret，用户在浏览器里输码；
 *  2. 本地回调（`startCallbackFlow`）：本机 127.0.0.1 起临时服务收 code，用 client secret 或 PKCE 换令牌。
 *
 * @module dsh-github-connect/oauth
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

/** GitHub CLI 使用的公开 device-flow client id（公开标识，不是密钥）。可被参数覆盖。 */
export const DEFAULT_CLIENT_ID = '178c6fc778ccc68e1d6a';

/** 设备码申请端点路径。 */
export const DEVICE_CODE_PATH = '/login/device/code';
/** 令牌交换端点路径（设备流轮询与回调换令牌共用）。 */
export const ACCESS_TOKEN_PATH = '/login/oauth/access_token';
/** 令牌自检端点路径。 */
export const USER_PATH = '/user';

/** 默认 User-Agent（GitHub API 要求带 UA）。 */
export const DEFAULT_USER_AGENT = 'dsh-github-connect/0.1.0';

/**
 * github.com 不可达（DNS 被污染 / 黑洞）时的默认备用入口。
 * 连接这些 IP 时 TLS SNI 与 `Host` 头仍然是 `github.com`，证书照常按域名校验。
 */
export const DEFAULT_IP_CANDIDATES = Object.freeze([
  '140.82.113.4',
  '140.82.112.3',
  '140.82.114.4',
  '140.82.116.3',
  '20.27.177.113',
  '4.237.22.38',
]);

/** 值得换入口重试的网络错误码。 */
const RETRYABLE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'EADDRNOTAVAIL',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** 轮询时把「连续网络错误」忍受到这个次数才判定失败。 */
const MAX_CONSECUTIVE_NETWORK_ERRORS = 3;

/** 看起来像 GitHub 令牌的字面量（用于兜底遮蔽）。 */
const SECRET_PATTERNS = [
  /\bgh[a-z]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
];

/** 本模块所有失败都带结构化 `code` / `attempts`。 */
export class OAuthError extends Error {
  /**
   * @param {string} message 已经遮蔽过的错误信息
   * @param {{ code?: string|null, attempts?: unknown[], status?: number|null }} [info]
   */
  constructor(message, info = {}) {
    super(scrubSecrets(message));
    this.name = 'OAuthError';
    this.code = info.code ?? null;
    this.attempts = info.attempts ?? [];
    this.status = info.status ?? null;
  }
}

/**
 * 把秘密压成「前几位 + 长度」，永不回显完整值。
 * @param {unknown} value
 * @param {{ keep?: number }} [options]
 * @returns {string}
 */
export function maskSecret(value, options = {}) {
  const keep = options.keep ?? 4;
  if (value === null || value === undefined) return '(none)';
  const raw = String(value);
  if (raw.length === 0) return '(empty)';
  if (raw.length <= keep) return `***(${raw.length} chars)`;
  return `${raw.slice(0, keep)}***<redacted ${raw.length} chars>`;
}

/**
 * 兜底遮蔽：把任意文本里形如 GitHub 令牌的子串替换成掩码。
 * @param {unknown} text
 * @returns {string}
 */
export function scrubSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => maskSecret(match));
  }
  return out;
}

/**
 * 解析 `x-oauth-scopes` 响应头。
 * @param {unknown} headerValue
 * @returns {string[]}
 */
export function parseScopes(headerValue) {
  if (headerValue === null || headerValue === undefined) return [];
  return String(headerValue)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * 构造授权页地址。GitHub 的 device code 响应里**没有** `verification_uri_complete`
 * （实测字段恰好是 device_code/user_code/verification_uri/expires_in/interval），
 * 所以预填用户码只能靠 `?user_code=` 查询参数，属于尽力而为：即使 GitHub 忽略它，
 * 用户仍能照着界面上显示的码手输。
 * @param {string} verificationUri
 * @param {string} userCode
 * @returns {string}
 */
export function buildAuthorizeUrl(verificationUri, userCode) {
  const base = String(verificationUri ?? '');
  if (base.length === 0) return '';
  if (userCode === null || userCode === undefined || String(userCode).length === 0) return base;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}user_code=${encodeURIComponent(String(userCode))}`;
}

/** 可重试的网络错误吗？ */
function isRetryable(error) {
  if (error === null || error === undefined) return false;
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return false;
  return RETRYABLE_CODES.has(String(error.code ?? ''));
}

/** 把错误转成可安全外传的形状。 */
function describeError(error) {
  return {
    message: scrubSecrets(error?.message ?? String(error)),
    code: error?.code ?? null,
  };
}

/**
 * 把候选入口（字符串 IP、`ip:port`、`{ ip|host, port }`）归一化。
 * @param {unknown} candidate
 * @param {{ port: number, defaultPort: number }} defaults `port` = 兜底端口，`defaultPort` = 协议默认端口（用于省略显示）
 * @returns {{ host: string, port: number, label: string }}
 */
function normalizeCandidate(candidate, defaults) {
  if (candidate === null || candidate === undefined) {
    throw new OAuthError('ipCandidates 里出现空条目');
  }
  let host;
  let port = defaults.port;
  if (typeof candidate === 'object') {
    host = String(candidate.ip ?? candidate.host ?? '');
    if (Number.isInteger(candidate.port)) port = candidate.port;
  } else {
    const raw = String(candidate).trim();
    const match = /^(.*?):(\d+)$/.exec(raw);
    if (match && !raw.includes('::')) {
      host = match[1];
      port = Number(match[2]);
    } else {
      host = raw;
    }
  }
  if (host.length === 0) throw new OAuthError('ipCandidates 里有空主机');
  return { host, port, label: port === defaults.defaultPort ? host : `${host}:${port}` };
}

/**
 * 发一次请求。成功 → `{ status, headers, body, json }`；失败 → reject（带 `code`）。
 * @param {object} spec
 * @returns {Promise<{status:number, headers:object, body:string, json:any}>}
 */
function httpRequestOnce(spec) {
  const {
    protocol,
    connectHost,
    port,
    tlsServerName,
    method,
    path,
    headers,
    body,
    timeoutMs,
    signal,
  } = spec;
  return new Promise((resolve, reject) => {
    const isTls = protocol === 'https:';
    const mod = isTls ? https : http;
    /** @type {import('node:http').RequestOptions} */
    const options = {
      method,
      host: connectHost,
      port,
      path,
      headers,
      signal,
    };
    // 用 IP 连接时，SNI 必须仍是逻辑主机名，证书才会按域名校验。
    if (isTls && tlsServerName) options.servername = tlsServerName;

    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = mod.request(options, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        /** @type {any} */
        let json = null;
        try {
          json = data.length > 0 ? JSON.parse(data) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers ?? {}, body: data, json });
      });
      res.on('error', fail);
    });

    req.setTimeout(timeoutMs, () => {
      const error = new Error(`请求超时（${timeoutMs}ms 无响应）`);
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    });
    req.on('error', fail);
    if (body !== undefined && body !== null && body.length > 0) req.write(body);
    req.end();
  });
}

/**
 * 建一个绑定了逻辑主机（默认 github.com）的传输层。
 *
 * 行为：先用正常 DNS 直连 `host`；只有碰上「连接类」失败（超时 / ECONNRESET / ENOTFOUND /
 * EAI_AGAIN / ECONNREFUSED ...）才逐个换 `ipCandidates` 重试。HTTP 状态码（4xx/5xx）
 * 不是传输失败，原样返回给调用方判断。真正的入口记在 `describe()` 里。
 *
 * @param {object} [options]
 * @param {string} [options.host='github.com'] 逻辑主机名（同时用于 TLS SNI 与 Host 头）
 * @param {'https:'|'http:'} [options.protocol='https:'] 传输协议（测试用的假服务器走 http）
 * @param {number} [options.port] 端口；默认按协议取 443/80
 * @param {unknown[]} [options.ipCandidates] 备用 IP 列表，元素可为 `'1.2.3.4'` / `'1.2.3.4:8443'` / `{ ip, port }`
 * @param {number} [options.timeoutMs=20000] 单次请求超时
 * @param {boolean} [options.preferDirect=true] 是否先试直连（false = 优先备用 IP）
 * @param {object} [options.headers] 附加到每次请求的默认头
 * @param {(message: string, meta?: object) => void} [options.log] 可选日志回调（内容已遮蔽）
 * @returns {{ post: Function, get: Function, describe: Function, host: string, protocol: string, port: number, endpoint: string }}
 */
/**
 * 备用入口并发竞速时，单个连接的超时上限。
 *
 * 备用 IP 常常一半是死的（TCP 黑洞，要等到超时才放弃）。按 requestTimeoutMs
 * （默认 20 秒）一个个顺序等，用户要等好几分钟；竞速 + 8 秒上限把「试错」压到
 * 一次往返的量级。
 */
const FALLBACK_TIMEOUT_MS = 8000;

/**
 * 记住「上次真的通了」的备用入口，键是 `protocol//host:port`。
 *
 * 这一步很关键：备用 IP 的可用性是**会漂移**的（实测同一天里 140.82.121.3 可用、
 * 次日变成 140.82.112.3 可用）。记住赢家之后，同一个进程里后续请求直接打它，
 * 不必再交一次试错成本。放在模块作用域，所以同一个宿主的多个 transport 共享。
 * @type {Map<string, string>}
 */
const preferredFallback = new Map();

export function createTransport(options = {}) {
  const host = options.host ?? 'github.com';
  const protocol = options.protocol ?? 'https:';
  const defaultPort = protocol === 'http:' ? 80 : 443;
  const port = Number.isInteger(options.port) && options.port > 0 ? options.port : defaultPort;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
  const preferDirect = options.preferDirect !== false;
  const baseHeaders = { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json', ...(options.headers ?? {}) };
  const log = typeof options.log === 'function' ? options.log : undefined;
  const candidates = (options.ipCandidates ?? DEFAULT_IP_CANDIDATES)
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => normalizeCandidate(entry, { port, defaultPort }));

  const endpoint = `${protocol}//${host}${port === defaultPort ? '' : `:${port}`}`;
  /** @type {{ mode: 'unknown'|'direct'|'ip-fallback', lastEntry: object|null, attempts: object[] }} */
  const state = { mode: 'unknown', lastEntry: null, attempts: [] };

  /**
   * 构造本次请求的入口计划。
   *
   * 返回 `{ head, tail }`：`head` 按顺序试（已知能通的备用入口 → 直连），`tail` 是
   * 剩下的备用入口，交给竞速一起打（见 {@link raceFallbacks}）。顺序回退的老做法有个
   * 致命问题：GitHub 的边缘节点里有不少「TCP 能连通、但对你请求的主机名答 404/400」，
   * 顺序试就会被这种节点提前截胡，明明后面有能答 200 的入口也走不到。
   *
   * @param {{ host?: string, ip?: string, port?: number }} override 单次请求的主机覆盖
   * @param {string} targetHost 逻辑主机（用于 Host 头与判定是否被覆盖）
   */
  function buildPlan(override, targetHost) {
    if (override?.ip) {
      return { head: [{ kind: 'ip-fallback', host: override.ip, port: override.port ?? port, label: override.ip }], tail: [] };
    }
    if (override?.host !== undefined && override.host !== host) {
      // 换了逻辑主机就只直连它：备用 IP 是原主机的地址，套到别的主机上既错又危险。
      const portForOverride = override.port ?? port;
      return {
        head: [{
          kind: 'direct',
          host: targetHost,
          port: portForOverride,
          label: portForOverride === defaultPort ? targetHost : `${targetHost}:${portForOverride}`,
        }],
        tail: [],
      };
    }
    if (override?.port !== undefined && override.port !== port) {
      // 只换端口（例如测试里的假 api 端点）：同样只走这一个入口，不套备用 IP。
      return {
        head: [{
          kind: 'direct',
          host: targetHost,
          port: override.port,
          label: override.port === defaultPort ? targetHost : `${targetHost}:${override.port}`,
        }],
        tail: [],
      };
    }

    const direct = { kind: 'direct', host, port, label: host };
    const fallbacks = candidates.map((candidate) => ({
      kind: 'ip-fallback',
      host: candidate.host,
      port: candidate.port,
      label: candidate.label,
    }));

    const known = preferredFallback.get(endpoint);
    const winner = known === undefined ? [] : fallbacks.filter((entry) => entry.label === known);
    const rest = fallbacks.filter((entry) => entry.label !== known);
    return {
      // 已知能通的入口排在最前 —— 直连在本机是黑洞，没必要每次先等它超时。
      head: [...winner, ...(preferDirect ? [direct] : [])],
      tail: rest,
    };
  }

  /**
   * 单个入口发一次请求（纯 I/O，不改状态）。
   * @param {object} entry
   * @param {object} opts
   */
  function hit(entry, { method, path, headers, body, targetHost, signal, timeoutOverride }) {
    const budget = timeoutOverride ?? timeoutMs;
    return httpRequestOnce({
      protocol,
      connectHost: entry.host,
      port: entry.port,
      tlsServerName: targetHost,
      method,
      path,
      headers,
      body,
      timeoutMs: entry.kind === 'ip-fallback' ? Math.min(budget, FALLBACK_TIMEOUT_MS) : budget,
      signal,
    });
  }

  /**
   * 备用入口并发竞速。
   *
   * 规则：谁先给出 **2xx** 谁赢（拿到就掐掉其它还在飞的连接）；若全都没有 2xx，
   * 就取最先返回的那个响应（保留原有语义：状态码交给上层判断）；若所有入口都连不上，
   * 返回收集到的失败信息。
   *
   * @param {object[]} entries
   * @param {object} context
   * @returns {Promise<{ entry?: object, response?: object, failures: object[] }>}
   */
  function raceFallbacks(entries, context) {
    return new Promise((resolve) => {
      if (entries.length === 0) {
        resolve({ failures: [] });
        return;
      }
      const controllers = [];
      const failures = [];
      let pending = entries.length;
      let firstResponse;

      const settleIfDone = () => {
        if (pending > 0) return;
        resolve(
          firstResponse === undefined
            ? { failures }
            : { entry: firstResponse.entry, response: firstResponse.response, failures },
        );
      };

      for (const entry of entries) {
        const controller = new AbortController();
        controllers.push(controller);
        // 调用方自己的取消信号同样要生效（两者任一触发就中断）。
        const signal = context.signal === undefined ? controller.signal : AbortSignal.any([context.signal, controller.signal]);
        hit(entry, { ...context, signal })
          .then((response) => {
            if (response.status >= 200 && response.status < 300) {
              // 拿到 2xx 就收工：掐掉其它还在飞的连接，不等它们超时。
              for (const other of controllers) other.abort();
              resolve({ entry, response, failures });
              return;
            }
            // 不是 2xx（典型是「TCP 通、但答 404/400」的边缘节点）先记着，
            // 继续等别人 —— 这正是顺序回退会被截胡的那个坑。
            if (firstResponse === undefined) firstResponse = { entry, response };
          })
          .catch((error) => {
            if (error?.name !== 'AbortError' && error?.code !== 'ABORT_ERR') failures.push({ entry, error });
          })
          .finally(() => {
            pending -= 1;
            settleIfDone();
          });
      }
    });
  }

  /**
   * @param {'GET'|'POST'} method
   * @param {string} path
   * @param {object} [opts]
   */
  async function request(method, path, opts = {}) {
    const targetHost = opts.host ?? host;
    const targetPort = opts.port ?? port;
    const plan = buildPlan(opts, targetHost);
    const hostHeader = targetPort === defaultPort ? targetHost : `${targetHost}:${targetPort}`;
    const headers = { ...baseHeaders, host: hostHeader, ...(opts.headers ?? {}) };
    const body = opts.body;
    if (body !== undefined && body !== null && body.length > 0) {
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    /** @type {object[]} */
    const attempts = [];
    let lastError;

    /** 记账并返回响应。 */
    const ok = (entry, response) => {
      state.mode = entry.kind === 'direct' ? 'direct' : 'ip-fallback';
      state.lastEntry = { host: entry.label, mode: state.mode, at: Date.now() };
      state.attempts = attempts.concat([{ mode: entry.kind, host: entry.label, ok: true, code: null, message: null }]);
      // 只把**真的答对了**的备用入口记成赢家。曾经这里不看状态码，于是「TCP 通、但答 301」
      // 的错 vhost 入口被记下来，之后每次请求都先打它、直接吃 301 短路（api.github.com 的
      // 校验就这么被永久截胡）。记住一个坏入口比不记更糟。
      if (entry.kind === 'ip-fallback' && response.status >= 200 && response.status < 300) {
        preferredFallback.set(endpoint, entry.label);
      }
      return response;
    };

    for (const entry of plan.head) {
      try {
        const response = await hit(entry, { method, path, headers, body, targetHost, signal: opts.signal, timeoutOverride: opts.timeoutMs });
        if (entry.kind === 'ip-fallback' && response.status >= 300 && response.status < 400) {
          // 备用 IP 本来是「另一个主机」的地址时，边缘节点常回 3xx（vhost 不对）。这不是
          // 我们要的答案：记一笔、继续试后面的入口，别让它把整条链短路掉。
          attempts.push({
            mode: entry.kind,
            host: entry.label,
            ok: false,
            code: `HTTP ${response.status}`,
            message: '备用入口重定向（疑似错误 vhost）',
          });
          state.attempts = attempts.slice();
          log?.(`transport: 备用入口 ${entry.label} 返回 ${response.status}（疑似错误 vhost），继续试下一个入口`);
          continue;
        }
        return ok(entry, response);
      } catch (error) {
        const info = describeError(error);
        attempts.push({ mode: entry.kind, host: entry.label, ok: false, code: info.code, message: info.message });
        state.attempts = attempts.slice();
        lastError = error;
        if (opts.signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') break;
        if (!isRetryable(error)) break;
        log?.(`transport: ${entry.kind} 入口 ${entry.label} 失败（${info.code ?? 'unknown'}），尝试下一个入口`);
      }
    }

    if (plan.tail.length > 0 && !opts.signal?.aborted) {
      const raced = await raceFallbacks(plan.tail, { method, path, headers, body, targetHost, signal: opts.signal, timeoutOverride: opts.timeoutMs });
      for (const failure of raced.failures) {
        const info = describeError(failure.error);
        attempts.push({ mode: failure.entry.kind, host: failure.entry.label, ok: false, code: info.code, message: info.message });
      }
      state.attempts = attempts.slice();
      if (raced.response !== undefined) {
        if (raced.failures.length > 0) {
          log?.(`transport: 备用入口竞速命中 ${raced.entry.label}（另有 ${raced.failures.length} 个入口失败）`);
        }
        return ok(raced.entry, raced.response);
      }
      lastError = raced.failures.at(-1)?.error ?? lastError;
    }

    const described = describeError(lastError ?? new Error('没有可用的入口'));
    return { error: { message: described.message, code: described.code, attempts } };
  }

  /** 表单 POST。@returns {Promise<object>} */
  function post(path, fields = {}, opts = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (value === null || value === undefined) continue;
      params.append(key, String(value));
    }
    return request('POST', path, {
      ...opts,
      body: params.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.headers ?? {}) },
    });
  }

  /** GET。@returns {Promise<object>} */
  function get(path, headers = {}, opts = {}) {
    return request('GET', path, { ...opts, headers: { ...(headers ?? {}), ...(opts.headers ?? {}) } });
  }

  /**
   * 报告真正用上的入口（给 UI / 日志用）。
   * @returns {{ endpoint: string, mode: string, host: string, protocol: string, port: number, lastEntry: object|null, attempts: object[] }}
   */
  function describe() {
    return {
      endpoint,
      mode: state.mode,
      host,
      protocol,
      port,
      lastEntry: state.lastEntry,
      attempts: state.attempts.slice(),
    };
  }

  return { post, get, describe, host, protocol, port, endpoint };
}

/**
 * 申请设备码。
 *
 * 实测 GitHub 的响应字段恰好是 `device_code / user_code / verification_uri / expires_in /
 * interval`，**没有** `verification_uri_complete`，因此 `authorizeUrl` 是尽力预填。
 *
 * @param {ReturnType<typeof createTransport>} transport
 * @param {{ clientId?: string, scope?: string, deviceCodePath?: string, signal?: AbortSignal, log?: Function }} [options]
 * @returns {Promise<{ deviceCode: string, userCode: string, verificationUri: string, authorizeUrl: string, expiresIn: number, interval: number, raw: object }>}
 * @throws {OAuthError} 传输失败或响应里没有设备码
 */
export async function requestDeviceCode(transport, options = {}) {
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const scope = options.scope;
  const log = typeof options.log === 'function' ? options.log : undefined;
  if (!clientId) throw new OAuthError('缺少 clientId');

  const fields = { client_id: clientId };
  if (scope !== undefined && scope !== null && String(scope).trim().length > 0) fields.scope = String(scope).trim();

  const response = await transport.post(options.deviceCodePath ?? DEVICE_CODE_PATH, fields, {
    signal: options.signal,
  });
  if (response.error) {
    throw new OAuthError(`申请设备码失败：${response.error.message}`, {
      code: response.error.code,
      attempts: response.error.attempts,
    });
  }
  const payload = response.json ?? null;
  if (response.status < 200 || response.status >= 300 || payload === null) {
    throw new OAuthError(`申请设备码失败：HTTP ${response.status}`, { status: response.status });
  }
  if (typeof payload.error === 'string') {
    throw new OAuthError(`申请设备码被拒绝：${payload.error_description ?? payload.error}`, {
      code: payload.error,
      status: response.status,
    });
  }
  const deviceCode = payload.device_code;
  const userCode = payload.user_code;
  const verificationUri = payload.verification_uri;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new OAuthError('设备码响应缺少 device_code/user_code/verification_uri', {
      status: response.status,
    });
  }

  const expiresIn = Number.isFinite(payload.expires_in) ? Number(payload.expires_in) : 900;
  const interval = Number.isFinite(payload.interval) && Number(payload.interval) > 0 ? Number(payload.interval) : 5;
  const authorizeUrl = buildAuthorizeUrl(verificationUri, userCode);
  log?.('device flow: 已取得设备码，等待用户授权', { expiresIn, interval });

  return { deviceCode, userCode, verificationUri, authorizeUrl, expiresIn, interval, raw: payload };
}

/** 可被 AbortSignal 中断的 sleep。 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('已取消');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    function onAbort() {
      clearTimeout(timer);
      const error = new Error('已取消');
      error.name = 'AbortError';
      reject(error);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 轮询换令牌（设备流）。
 *
 * 先等一个 interval 再发第一次请求（否则 GitHub 会回 `slow_down`）；`slow_down` 会带新的
 * `interval`，据此拉长节奏。网络类失败不立刻判死，连续 {@link MAX_CONSECUTIVE_NETWORK_ERRORS}
 * 次才返回 `reason: 'error'`。
 *
 * @param {ReturnType<typeof createTransport>} transport
 * @param {object} options
 * @param {string} options.clientId
 * @param {string} options.deviceCode
 * @param {number} [options.intervalSeconds=5]
 * @param {number} [options.expiresInSeconds=900]
 * @param {AbortSignal} [options.signal]
 * @param {(tick: { elapsedMs: number, remainingMs: number, error: string|null, intervalSeconds: number }) => void} [options.onTick]
 * @param {string} [options.tokenPath]
 * @param {Function} [options.log]
 * @returns {Promise<{ ok: true, token: string, scope: string, tokenType: string, raw: object } | { ok: false, reason: 'expired'|'denied'|'timeout'|'error'|'aborted', detail: string }>}
 */
export async function pollForToken(transport, options = {}) {
  const { clientId, deviceCode, signal, onTick } = options;
  const log = typeof options.log === 'function' ? options.log : undefined;
  const tokenPath = options.tokenPath ?? ACCESS_TOKEN_PATH;
  const expiresInSeconds = Number.isFinite(options.expiresInSeconds) ? Number(options.expiresInSeconds) : 900;
  let intervalSeconds = Number.isFinite(options.intervalSeconds) && options.intervalSeconds > 0 ? Number(options.intervalSeconds) : 5;
  if (!clientId) return { ok: false, reason: 'error', detail: '缺少 clientId' };
  if (!deviceCode) return { ok: false, reason: 'error', detail: '缺少 deviceCode' };

  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, expiresInSeconds) * 1000;
  let consecutiveNetworkErrors = 0;

  for (;;) {
    if (signal?.aborted) return { ok: false, reason: 'aborted', detail: '已取消' };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { ok: false, reason: 'timeout', detail: `等待授权超时（${expiresInSeconds}s）` };
    }

    try {
      await sleep(Math.min(intervalSeconds * 1000, remainingMs), signal);
    } catch {
      return { ok: false, reason: 'aborted', detail: '已取消' };
    }

    const response = await transport.post(
      tokenPath,
      {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
      { signal },
    );

    if (response.error) {
      // 取消（用户主动 / host 主动 abort）不算失败：不打日志、不计数，直接按 aborted 汇报，
      // 让 host 能区分「用户取消」与「真失败」。
      if (signal?.aborted || response.error.code === 'ABORT_ERR') {
        return { ok: false, reason: 'aborted', detail: '已取消' };
      }
      consecutiveNetworkErrors += 1;
      const detail = scrubSecrets(response.error.message);
      onTick?.({
        elapsedMs: Date.now() - startedAt,
        remainingMs: Math.max(0, deadline - Date.now()),
        error: detail,
        intervalSeconds,
      });
      log?.(`device flow: 轮询网络失败（${consecutiveNetworkErrors}/${MAX_CONSECUTIVE_NETWORK_ERRORS}）：${detail}`);
      if (consecutiveNetworkErrors >= MAX_CONSECUTIVE_NETWORK_ERRORS) {
        return { ok: false, reason: 'error', detail };
      }
      continue;
    }
    consecutiveNetworkErrors = 0;

    const payload = response.json ?? {};
    onTick?.({
      elapsedMs: Date.now() - startedAt,
      remainingMs: Math.max(0, deadline - Date.now()),
      error: null,
      intervalSeconds,
    });

    if (typeof payload.access_token === 'string' && payload.access_token.length > 0) {
      log?.('device flow: 已取得令牌', { token: maskSecret(payload.access_token) });
      return {
        ok: true,
        token: payload.access_token,
        scope: typeof payload.scope === 'string' ? payload.scope : '',
        tokenType: typeof payload.token_type === 'string' ? payload.token_type : '',
        raw: payload,
      };
    }

    const errorCode = typeof payload.error === 'string' ? payload.error : null;
    switch (errorCode) {
      case 'authorization_pending':
        continue;
      case 'slow_down': {
        const suggested = Number(payload.interval);
        intervalSeconds = Number.isFinite(suggested) && suggested > 0 ? suggested : intervalSeconds + 5;
        log?.('device flow: GitHub 要求放慢轮询', { intervalSeconds });
        continue;
      }
      case 'expired_token':
        return { ok: false, reason: 'expired', detail: '设备码已过期，请重新开始授权' };
      case 'access_denied':
        return { ok: false, reason: 'denied', detail: '用户拒绝授权' };
      default: {
        const detail = scrubSecrets(payload.error_description ?? errorCode ?? `HTTP ${response.status}`);
        return { ok: false, reason: 'error', detail };
      }
    }
  }
}

/**
 * 用 `GET /user` 校验令牌，并从 `x-oauth-scopes` 读权限。
 *
 * @param {ReturnType<typeof createTransport>} transport
 * @param {string} token
 * @param {{ userPath?: string, apiHost?: string, apiIp?: string, apiPort?: number, signal?: AbortSignal, log?: Function }} [options]
 * @returns {Promise<{ ok: true, login: string, scopes: string[], scopeString: string, user: object } | { ok: false, detail: string }>}
 */
export async function verifyToken(transport, token, options = {}) {
  if (!token) return { ok: false, detail: '没有令牌可校验' };
  const log = typeof options.log === 'function' ? options.log : undefined;
  // 默认沿用 transport 自己的主机（调用方通常已用 api.github.com 建好 transport）；
  // 只有显式给了 apiHost/apiIp 才做覆盖。
  const overrides = {};
  if (options.apiHost) overrides.host = options.apiHost;
  if (options.apiIp) overrides.ip = options.apiIp;
  if (Number.isInteger(options.apiPort)) overrides.port = options.apiPort;

  const response = await transport.get(
    options.userPath ?? USER_PATH,
    { authorization: `Bearer ${token}` },
    { ...overrides, signal: options.signal },
  );

  if (response.error) {
    log?.('verify: 网络失败', { detail: response.error.message });
    return { ok: false, detail: scrubSecrets(response.error.message) };
  }
  const scopes = parseScopes(response.headers?.['x-oauth-scopes']);
  const payload = response.json;
  if (response.status < 200 || response.status >= 300 || payload === null || typeof payload.login !== 'string') {
    return { ok: false, detail: `HTTP ${response.status}` };
  }
  log?.('verify: 令牌有效', { login: payload.login, scopes: scopes.join(' ') });
  return {
    ok: true,
    login: payload.login,
    scopes,
    scopeString: scopes.join(' '),
    user: payload,
  };
}

/** 在 127.0.0.1 上监听，首选端口被占用时退回临时端口。 */
function listenOnLoopback(server, preferredPort) {
  const attempt = (port) =>
    new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address());
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

  return attempt(preferredPort).catch((error) => {
    if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') throw error;
    return attempt(0);
  });
}

/** 关闭服务：先优雅 close，必要时再强制断开残留连接。 */
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      done();
    }, 300);
    server.close(done);
  });
}

/**
 * 本地回调授权（零输入）。在本机 127.0.0.1 起临时 http 服务收 `code`：
 * 校验 `state`，随后用 client secret 或 PKCE（`code_verifier`/`code_challenge`）换令牌。
 * 无论成功、失败、超时还是取消，**服务一定被关闭**。
 *
 * @param {object} options
 * @param {string} [options.clientId]
 * @param {string} [options.clientSecret] 给了就走 client_secret，否则自动启用 PKCE
 * @param {string} [options.scope]
 * @param {string} [options.authorizationEndpoint='https://github.com/login/oauth/authorize']
 * @param {string} [options.tokenEndpoint='https://github.com/login/oauth/access_token']
 * @param {string} [options.redirectPath='/callback']
 * @param {number} [options.preferredPort=8919]
 * @param {number} [options.timeoutMs=300000]
 * @param {(authorizeUrl: string) => void|Promise<void>} [options.openUrl]
 * @param {(info: { authorizeUrl: string, redirectUri: string, port: number, expiresAt: number, expiresInMs: number, usePkce: boolean }) => void} [options.onWaiting]
 * @param {AbortSignal} [options.signal]
 * @param {ReturnType<typeof createTransport>} [options.transport] 复用已有传输层（例如已配好 IP 回退的）
 * @param {unknown[]} [options.ipCandidates]
 * @param {number} [options.requestTimeoutMs]
 * @param {Function} [options.log]
 * @returns {Promise<{ ok: true, token: string, scope: string, tokenType: string, raw: object } | { ok: false, reason: 'denied'|'timeout'|'aborted'|'state_mismatch'|'error', detail: string }>}
 */
export async function startCallbackFlow(options = {}) {
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const clientSecret = options.clientSecret || '';
  const scope = options.scope ?? '';
  const authorizationEndpoint = options.authorizationEndpoint ?? 'https://github.com/login/oauth/authorize';
  const tokenEndpoint = options.tokenEndpoint ?? 'https://github.com/login/oauth/access_token';
  const redirectPath = options.redirectPath ?? '/callback';
  const preferredPort = Number.isInteger(options.preferredPort) ? options.preferredPort : 8919;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 300000;
  const signal = options.signal;
  const log = typeof options.log === 'function' ? options.log : undefined;

  if (!clientId) return { ok: false, reason: 'error', detail: '缺少 clientId' };
  if (signal?.aborted) return { ok: false, reason: 'aborted', detail: '已取消' };

  const usePkce = clientSecret === '';
  const state = crypto.randomBytes(16).toString('hex');
  const codeVerifier = usePkce ? crypto.randomBytes(32).toString('base64url') : null;
  const codeChallenge = usePkce
    ? crypto.createHash('sha256').update(codeVerifier).digest('base64url')
    : null;

  let transport = options.transport;
  if (!transport) {
    const endpointUrl = new URL(tokenEndpoint);
    transport = createTransport({
      host: endpointUrl.hostname,
      protocol: endpointUrl.protocol,
      port: Number(endpointUrl.port) || undefined,
      ipCandidates: options.ipCandidates,
      timeoutMs: options.requestTimeoutMs,
    });
  }
  const tokenPath = `${new URL(tokenEndpoint).pathname}${new URL(tokenEndpoint).search}`;

  const server = http.createServer();
  let address;
  try {
    address = await listenOnLoopback(server, preferredPort);
  } catch (error) {
    return { ok: false, reason: 'error', detail: `本地回调服务无法启动：${scrubSecrets(error?.message)}` };
  }
  const port = address.port;
  const redirectUri = `http://127.0.0.1:${port}${redirectPath}`;

  const authorizeUrl = new URL(authorizationEndpoint);
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  if (String(scope).trim().length > 0) authorizeUrl.searchParams.set('scope', String(scope).trim());
  authorizeUrl.searchParams.set('state', state);
  if (usePkce) {
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  }
  const authorizeUrlString = authorizeUrl.toString();

  /** @type {(value: any) => void} */
  let settle;
  const outcome = new Promise((resolve) => {
    settle = resolve;
  });

  let answered = false;
  const answer = (res, status, title, message) => {
    if (answered) return;
    answered = true;
    const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;padding:2rem">${
      `<h1>${title}</h1><p>${message}</p>`
    }</body>`;
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end(html);
  };

  server.on('request', (req, res) => {
    const requestUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (requestUrl.pathname !== redirectPath) {
      res.writeHead(404, { connection: 'close' });
      res.end('not found');
      return;
    }
    const params = requestUrl.searchParams;
    if (params.get('state') !== state) {
      answer(res, 400, '授权失败', 'state 校验不通过，已忽略这次回调。请重新发起授权。');
      settle({ ok: false, reason: 'state_mismatch', detail: 'state 参数与本次授权不一致' });
      return;
    }
    const errorParam = params.get('error');
    if (errorParam) {
      answer(res, 200, '授权未完成', `GitHub 返回：${errorParam}`);
      settle({
        ok: false,
        reason: errorParam === 'access_denied' ? 'denied' : 'error',
        detail: scrubSecrets(params.get('error_description') ?? errorParam),
      });
      return;
    }
    const code = params.get('code');
    if (!code) {
      answer(res, 400, '授权失败', '回调里没有 code 参数。');
      settle({ ok: false, reason: 'error', detail: '回调缺少 code 参数' });
      return;
    }
    answer(res, 200, '授权完成', '可以关闭此页面回到 DeepSeek Harness。');
    settle({ __code: code });
  });

  const onAbort = () => settle({ ok: false, reason: 'aborted', detail: '已取消' });
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => settle({ ok: false, reason: 'timeout', detail: `等待浏览器回调超时（${Math.round(timeoutMs / 1000)}s）` }),
    timeoutMs,
  );

  try {
    log?.('callback flow: 本地回调服务已启动', { redirectUri, usePkce });
    options.onWaiting?.({
      authorizeUrl: authorizeUrlString,
      redirectUri,
      port,
      expiresAt: Date.now() + timeoutMs,
      expiresInMs: timeoutMs,
      usePkce,
    });
    try {
      await options.openUrl?.(authorizeUrlString);
    } catch (error) {
      log?.('callback flow: 打开浏览器失败（可手动访问授权 URL）', { detail: scrubSecrets(error?.message) });
    }

    const first = await outcome;
    if (first.ok === false) return first;

    const fields = {
      client_id: clientId,
      code: first.__code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    };
    if (usePkce) fields.code_verifier = codeVerifier;
    else fields.client_secret = clientSecret;

    const response = await transport.post(tokenPath, fields, { signal });
    if (response.error) {
      return { ok: false, reason: 'error', detail: scrubSecrets(response.error.message) };
    }
    const payload = response.json ?? {};
    if (typeof payload.access_token === 'string' && payload.access_token.length > 0) {
      log?.('callback flow: 已取得令牌', { token: maskSecret(payload.access_token) });
      return {
        ok: true,
        token: payload.access_token,
        scope: typeof payload.scope === 'string' ? payload.scope : '',
        tokenType: typeof payload.token_type === 'string' ? payload.token_type : '',
        raw: payload,
      };
    }
    const errorCode = typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
    return {
      ok: false,
      reason: errorCode === 'access_denied' ? 'denied' : 'error',
      detail: scrubSecrets(payload.error_description ?? errorCode),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await closeServer(server);
    log?.('callback flow: 本地回调服务已关闭');
  }
}
