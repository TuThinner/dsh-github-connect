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
 * @module dsh-github-connect/routes
 */

/** 本插件的端点前缀。 */
export const ROUTE_PREFIX = '/dsh-github-connect';
/** 客户端必须带上的自定义头。 */
export const ROUTE_HEADER = 'x-dsh-github-connect';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 生成端点表（纯函数，便于离线单测）。
 * @param options.connection - {@link createConnection} 的返回值。
 * @param options.getOrigin - 返回本站 origin（`http://127.0.0.1:1769`）或 undefined。
 * @param options.selfCheck - 可选：返回本插件的自检信息（装载情况、客户端模块是否入图）。
 * @returns `{kind, path, handler}` 数组，直接喂给 `ctx.webServer.register`。
 */
export function routeTable({ connection, getOrigin, selfCheck }) {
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
        sendJson(res, 200, await action());
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) });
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
      })),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/peek`,
      handler: endpoint('GET', async () => ({
        ok: true,
        status: connection.peek(),
        config: connection.configSummary(),
      })),
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/start`,
      handler: endpoint('POST', async () => ({ ...(await connection.start()), config: connection.configSummary() })),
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
      })),
    },
  ];
}

/**
 * 把端点表注册到 web server，并返回一个统一回收函数。
 * @param webServer - `ctx.webServer`。
 * @param connection - 连接状态机。
 * @param selfCheck - 可选：自检信息的生产者。
 */
export function registerRoutes(webServer, connection, selfCheck) {
  const table = routeTable({
    connection,
    getOrigin: () => webServer.getOrigin?.(),
    selfCheck,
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
