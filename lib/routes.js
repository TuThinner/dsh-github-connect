/**
 * 浏览器半边与 host 之间的专属通道：挂在 DSH 自带 web server 上的一组同源 HTTP 端点。
 *
 * 为什么不用自定义 RPC：DSH 的 host↔client 远程调用必须由 Typert 描述符声明，
 * 官方靠未随运行时发布的生成器产物（见 research/client-plugin-api.md §4）。
 * 而 `ctx.webServer.register({kind, path, handler})` 是官方公开的稳定接口
 * （dsh-client-hmr / dsh-client-modules / dsh-host-open-in-app 都在用），
 * 同一 origin 下 fetch 即可，零打包、零生成器、无 CORS。
 *
 * 安全：端点只监听本机，但仍按「同源 + 自定义头」双条件校验，挡掉其他本地网页
 * 用简单请求打过来的 CSRF 式调用（自定义头会触发预检，跨源必被浏览器拦下）。
 *
 * 端点分三类：
 *   - 连接状态与动作（status / peek / arm / claim / start / cancel / refresh / disconnect）
 *   - 打开授权页（open）：宿主调系统浏览器，**不依赖渲染进程的用户手势**
 *   - 日志（event / log）：卡片把「它那一侧发生了什么」报上来，再把两侧的日志读回去
 *
 * @module dsh-github-connect/routes
 */

/** 本插件的端点前缀。 */
export const ROUTE_PREFIX = '/dsh-github-connect';
/** 客户端必须带上的自定义头。 */
export const ROUTE_HEADER = 'x-dsh-github-connect';
/** 允许写进日志的客户端事件名（不许客户端随便造事件名）。 */
const CLIENT_EVENTS = new Set(['open.client', 'click', 'card.mount', 'card.reopen']);
/** 请求体上限：这些端点只收很小的 JSON。 */
const BODY_LIMIT = 8 * 1024;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** 读一个很小的 JSON 请求体；没有体就返回 undefined。 */
function readJsonBody(req, limit = BODY_LIMIT) {
  if (typeof req?.on !== 'function') return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (error) => reject(error));
  });
}

/**
 * 生成端点表（纯函数，便于离线单测）。
 * @param options.connection - {@link createConnection} 的返回值。
 * @param options.getOrigin - 返回本站 origin（`http://127.0.0.1:1769`）或 undefined。
 * @param options.selfCheck - 可选：返回本插件的自检信息（装载情况、客户端模块是否入图）。
 * @param options.log - 可选：连接日志（{ info, warn, error, recent, describe }）。
 * @param options.opener - 可选：系统浏览器打开器（{ open }），缺了 /open 会如实报不可用。
 * @param options.capabilities - 可选：本版能力标记，卡片用它做向后兼容。
 * @returns `{kind, path, handler}` 数组，直接喂给 `ctx.webServer.register`。
 */
export function routeTable({ connection, getOrigin, selfCheck, log, opener, capabilities = [] }) {
  const origin = () => {
    try {
      return getOrigin?.();
    } catch {
      return undefined;
    }
  };

  /**
   * 允许的 origin 集合。
   *
   * `webServer.getOrigin()` 给的是**绑定地址**形式（`http://127.0.0.1:3928`），但用户
   * 完全可能用 `http://localhost:3928` 打开客户端 —— 那是同一个服务、同一个端口，只是
   * 主机名写法不同。实测过：只比字符串的话，从 localhost 打开时所有 POST 都会被 403
   * （浏览器对同源 POST 一定带 Origin），表现成「卡片能看、按钮全没反应」。
   * 所以这里放行**同端口的各种 loopback 写法**；别的 origin（另一个本地页面、
   * file:// 的 `null`）照旧拒绝。
   *
   * 桌面壳（Electron）是另一条路径：页面跑在 `dsh-app://app`，请求先被壳转发给宿主，
   * 转发时 `origin` 头被删掉（见 main.js 的 forwardWebRequest），所以到这里是「无 origin」，
   * 走的是下面的放行分支 —— 那是壳自己做的同源校验。
   */
  function allowedOrigins() {
    const self = origin();
    if (typeof self !== 'string') return undefined;
    let parsed;
    try {
      parsed = new URL(self);
    } catch {
      return new Set([self]);
    }
    const port = parsed.port === '' ? '' : `:${parsed.port}`;
    const hosts = new Set([parsed.hostname, '127.0.0.1', 'localhost', '[::1]', '::1']);
    const set = new Set([self]);
    for (const host of hosts) set.add(`${parsed.protocol}//${host}${port}`);
    return set;
  }

  /** 双条件校验：自定义头 + 同源（同端口 loopback 视为同源）。 */
  function allowed(req, res) {
    if (req.headers?.[ROUTE_HEADER] === undefined) {
      sendJson(res, 403, { ok: false, error: `missing ${ROUTE_HEADER} header` });
      return false;
    }
    const site = req.headers?.origin;
    const origins = allowedOrigins();
    if (site !== undefined && origins !== undefined && !origins.has(site)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request refused' });
      return false;
    }
    return true;
  }

  /**
   * 包一层：方法校验 → 安全校验 → 执行动作。
   * @param method - 允许的 HTTP 方法。
   * @param action - 返回可序列化对象的异步函数。
   */
  const endpoint =
    (method, action) =>
    async (req, res) => {
      if (req.method !== method) {
        sendJson(res, 405, { ok: false, error: `use ${method}` });
        return;
      }
      if (!allowed(req, res)) return;
      try {
        sendJson(res, 200, await action(req));
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) });
      }
    };

  /** 日志调用一律容错：没有日志器时端点照常工作。 */
  const note = (level, event, message, data) => {
    try {
      log?.[level]?.(event, message, data);
    } catch {
      /* 日志失败不影响端点 */
    }
  };

  return [
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/status`,
      handler: endpoint('GET', async () => ({
        ok: true,
        status: await connection.status(),
        config: connection.configSummary(),
        capabilities,
      })),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/peek`,
      handler: endpoint('GET', async () => ({
        ok: true,
        status: connection.peek(),
        config: connection.configSummary(),
        capabilities,
      })),
    },
    {
      /**
       * 预取设备码：让「点连接」时授权 URL 已经在手里。
       * 只拿码、不开轮询；卡片照旧显示未连接。
       */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/arm`,
      handler: endpoint('POST', async (req) => {
        const body = await readJsonBody(req);
        const result = await connection.arm({ force: body?.force === true });
        return { ...result, status: connection.peek(), config: connection.configSummary() };
      }),
    },
    {
      /** 认领预取码：卡片在点击里同步打开页面之后立刻调它，开始等授权。 */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/claim`,
      handler: endpoint('POST', async (req) => {
        const body = await readJsonBody(req);
        const result = connection.claim(typeof body?.attempt === 'string' ? body.attempt : undefined);
        return { ...result, status: connection.peek() };
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/start`,
      handler: endpoint('POST', async () => ({ ...(await connection.start()), config: connection.configSummary() })),
    },
    {
      /**
       * 用系统默认浏览器打开授权页。
       *
       * 存在的理由：桌面壳对主窗口的 `window.open` 一律 `{action:'deny'}` 再转
       * `shell.openExternal`，而 Chromium 的弹窗拦截只认「用户手势」——本插件在
       * `useEffect` 里（异步拿到设备码之后）自动打开时手势已经过期，页面根本不会出现。
       * 宿主侧打开没有这个前提，而且能把「调了哪条命令、成功没有」写进日志。
       */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/open`,
      handler: endpoint('POST', async (req) => {
        const body = await readJsonBody(req);
        const url = typeof body?.url === 'string' ? body.url : '';
        if (typeof opener?.open !== 'function') {
          note('warn', 'open.host', '宿主没有配置浏览器打开器，无法在系统浏览器中打开', { url });
          return { ok: true, opened: false, error: '宿主没有配置浏览器打开器' };
        }
        const source = typeof body?.source === 'string' ? body.source : 'client';
        const result = await opener.open(url);
        if (result.ok === true) {
          note('info', 'open.host', `已在系统浏览器中打开授权页（${result.method}）`, {
            url: result.url ?? url,
            method: result.method,
            command: result.command,
            source,
          });
        } else {
          note('warn', 'open.host', `调用系统浏览器失败：${result.error ?? '未知原因'}`, {
            url,
            method: result.method,
            command: result.command,
            source,
          });
        }
        return { ok: true, opened: result.ok === true, method: result.method, command: result.command, error: result.error };
      }),
    },
    {
      /**
       * 卡片上报它那一侧的动作结果（尤其是 `window.open` 有没有被拦）。
       * 事件名走白名单，附带的字段会被日志器脱敏。
       */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/event`,
      handler: endpoint('POST', async (req) => {
        const body = await readJsonBody(req);
        const event = typeof body?.event === 'string' ? body.event : '';
        if (!CLIENT_EVENTS.has(event)) return { ok: false, error: `unknown event: ${event}` };
        const level = body?.ok === false ? 'warn' : 'info';
        const detail = typeof body?.detail === 'string' ? body.detail : '';
        const messages = {
          'open.client': body?.ok === false ? `卡片里打开授权页失败：${detail || '被拦截'}` : '卡片已把授权页交给浏览器',
          click: '用户点了「连接 GitHub」',
          'card.mount': '连接卡片已打开',
          'card.reopen': '连接卡片重新打开',
        };
        note(level, event, messages[event] ?? event, {
          attempt: typeof body?.attempt === 'string' ? body.attempt : undefined,
          url: typeof body?.url === 'string' ? body.url : undefined,
          method: typeof body?.method === 'string' ? body.method : undefined,
          ms: Number.isFinite(body?.ms) ? body.ms : undefined,
          userActivation: body?.userActivation === true ? true : undefined,
        });
        return { ok: true };
      }),
    },
    {
      /**
       * 读日志：卡片上的「连接日志」区块就靠它。默认最近 50 条。
       * `since` 可以只取增量（卡片轮询用）。
       */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/log`,
      handler: endpoint('GET', async (req) => {
        const query = (() => {
          try {
            return new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
          } catch {
            return new URLSearchParams();
          }
        })();
        const limit = Math.max(1, Math.min(Number(query.get('limit') ?? 50) || 50, 400));
        const sinceRaw = Number(query.get('since'));
        const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined;
        if (typeof log?.recent !== 'function') {
          return { ok: true, entries: [], meta: { available: false } };
        }
        return {
          ok: true,
          entries: log.recent(limit, { since }),
          meta: { available: true, ...(log.describe?.() ?? {}) },
        };
      }),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/cancel`,
      handler: endpoint('POST', async () => ({ ok: true, cancelled: connection.cancel().cancelled })),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/refresh`,
      handler: endpoint('POST', async () => ({ ok: true, status: await connection.refresh() })),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/disconnect`,
      handler: endpoint('POST', async () => ({ ...(await connection.disconnect()) })),
    },
    {
      /**
       * 自检：回答「这一版插件在这个宿主实例里真的装载了吗、客户端卡片模块进图了吗」。
       *
       * 存在的理由很实在：卡片长什么样只能在界面里看，而壳的 session 令牌拿不到，
       * 于是「线上到底是不是新的那一版」这件事原本只能靠肉眼。这个端点在插件自己的
       * 行一旦装载就必然存在（能回答即证明行活着），再借 `clientModules` 报出卡片模块
       * 的路径与字节数 —— 外部就能验证客户端侧不会渲染出旧卡片。
       */
      kind: 'exact',
      path: `${ROUTE_PREFIX}/selfcheck`,
      handler: endpoint('GET', async () => ({
        ok: true,
        self: typeof selfCheck === 'function' ? await selfCheck() : { available: false },
        config: connection.configSummary(),
        capabilities,
        log: log?.describe?.() ?? { available: false },
      })),
    },
  ];
}

/**
 * 把端点表注册到 web server，并返回一个统一回收函数。
 * @param webServer - `ctx.webServer`。
 * @param connection - 连接状态机。
 * @param selfCheck - 可选：自检信息的生产者。
 * @param options - 可选：{ log, opener, capabilities }
 */
export function registerRoutes(webServer, connection, selfCheck, options = {}) {
  const table = routeTable({
    connection,
    getOrigin: () => webServer.getOrigin?.(),
    selfCheck,
    ...options,
  });
  const disposers = table.map((route) => webServer.register(route));
  return () => {
    for (const dispose of disposers) {
      try {
        dispose?.();
      } catch {
        /* 已经被回收 */
      }
    }
  };
}
