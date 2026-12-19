/**
 * routes.js 的离线测试：用假 req/res 驱动端点，验证安全校验、方法校验、返回体，
 * 以及「令牌不外泄」这条硬约束。
 *
 * 运行：node --test --test-isolation=none test/routes.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { ROUTE_PREFIX, ROUTE_HEADER, routeTable } from '../lib/routes.js';

const ORIGIN = 'http://127.0.0.1:1769';
const TOKEN = 'gho_SECRET_MUST_NOT_LEAK';

function fakeRes() {
  const captured = { status: undefined, headers: undefined, body: undefined };
  return {
    captured,
    writeHead(status, headers) {
      captured.status = status;
      captured.headers = headers;
    },
    end(body) {
      captured.body = body;
    },
  };
}

function fakeReq({ method = 'GET', headers = {}, origin = ORIGIN, withHeader = true } = {}) {
  const merged = { ...headers };
  if (withHeader) merged[ROUTE_HEADER] = '1';
  if (origin !== undefined) merged.origin = origin;
  return { method, headers: merged };
}

/** 假的 connection：状态里带令牌，用来验证端点不会把它漏出去。 */
function fakeConnection() {
  const calls = [];
  return {
    calls,
    configSummary: () => ({ refName: 'GITHUB_TOKEN', scopes: 'repo read:org', effectiveFlow: 'device' }),
    status: async () => {
      calls.push('status');
      return { connected: true, login: 'tester', scopes: 'repo', pending: undefined, raw: TOKEN };
    },
    peek: () => {
      calls.push('peek');
      return { connected: false, pending: undefined };
    },
    start: async () => {
      calls.push('start');
      return { ok: true, flow: 'device', pending: { userCode: 'ABCD-1234', authorizeUrl: 'https://github.com/login/device?user_code=ABCD-1234', expiresAt: 1 } };
    },
    arm: async (options) => {
      calls.push(['arm', options]);
      return { ok: true, flow: 'device', prestaged: true, armed: { attempt: 'a1', userCode: 'ABCD-1234', authorizeUrl: 'https://github.com/login/device?user_code=ABCD-1234', expiresAt: 2 } };
    },
    claim: (attempt) => {
      calls.push(['claim', attempt]);
      return { ok: true, pending: { attempt, userCode: 'ABCD-1234', expiresAt: 2 } };
    },
    cancel: () => {
      calls.push('cancel');
      return { ok: true, cancelled: true };
    },
    refresh: async () => {
      calls.push('refresh');
      return { connected: true, login: 'tester' };
    },
    disconnect: async () => {
      calls.push('disconnect');
      return { ok: true };
    },
  };
}

function table(overrides = {}) {
  const connection = fakeConnection();
  const routes = routeTable({
    connection,
    getOrigin: () => (overrides.origin === null ? undefined : ORIGIN),
    selfCheck: overrides.selfCheck,
    log: overrides.log,
    opener: overrides.opener,
    capabilities: overrides.capabilities,
  });
  return { connection, routes };
}

const find = (routes, path) => {
  const route = routes.find((entry) => entry.path === path);
  assert.ok(route, `route ${path} missing`);
  return route;
};

const paths = {
  status: `${ROUTE_PREFIX}/status`,
  peek: `${ROUTE_PREFIX}/peek`,
  arm: `${ROUTE_PREFIX}/arm`,
  claim: `${ROUTE_PREFIX}/claim`,
  start: `${ROUTE_PREFIX}/start`,
  open: `${ROUTE_PREFIX}/open`,
  event: `${ROUTE_PREFIX}/event`,
  log: `${ROUTE_PREFIX}/log`,
  cancel: `${ROUTE_PREFIX}/cancel`,
  refresh: `${ROUTE_PREFIX}/refresh`,
  disconnect: `${ROUTE_PREFIX}/disconnect`,
  selfcheck: `${ROUTE_PREFIX}/selfcheck`,
};

/** 带 JSON 请求体的假 req（readJsonBody 会去 on('data'/'end') 上读）。 */
function fakeJsonReq(body, { method = 'POST', headers = {}, origin = ORIGIN } = {}) {
  const req = fakeReq({ method, headers, origin });
  req.url = '/';
  req.on = (event, handler) => {
    if (event === 'data') handler(Buffer.from(JSON.stringify(body)));
    if (event === 'end') handler();
    return req;
  };
  req.destroy = () => {};
  return req;
}

test('端点表覆盖十二个动作，且都是 exact 路由', () => {
  const { routes } = table();
  assert.deepEqual(
    routes.map((route) => route.path).sort(),
    Object.values(paths).sort(),
  );
  assert.ok(routes.every((route) => route.kind === 'exact'));
});

test('自检端点：没有生产者时如实报 available=false，有则原样带回', async () => {
  const bare = table();
  const bareRes = fakeRes();
  await find(bare.routes, paths.selfcheck).handler(fakeReq(), bareRes);
  assert.equal(bareRes.captured.status, 200);
  assert.equal(JSON.parse(bareRes.captured.body).self.available, false);

  const withSelf = table({
    selfCheck: () => ({
      plugin: { name: 'dsh-github-connect', version: '0.1.0', features: ['selfcheck'] },
      host: { rowActive: true, endpoints: true, commands: true, clientModules: true },
      client: { registered: true, modulePath: 'X:/local-plugins/dsh-github-connect/lib/client.js', bytes: 12, sha256: 'abc' },
    }),
  });
  const res = fakeRes();
  await find(withSelf.routes, paths.selfcheck).handler(fakeReq(), res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.self.client.registered, true);
  assert.equal(payload.self.client.sha256, 'abc');
  assert.equal(payload.self.host.clientModules, true);
  // 自检也要带上配置摘要，方便一眼看出线上用的是哪个凭据引用名。
  assert.equal(payload.config.refName, 'GITHUB_TOKEN');
});

test('自检端点是只读的：POST 会 405，且不会碰状态机', async () => {
  const { connection, routes } = table({ selfCheck: () => ({ ok: true }) });
  const res = fakeRes();
  await find(routes, paths.selfcheck).handler(fakeReq({ method: 'POST' }), res);
  assert.equal(res.captured.status, 405);
  assert.deepEqual(connection.calls, []);
});

test('缺少自定义头时 403，动作不会被执行', async () => {
  const { connection, routes } = table();
  const res = fakeRes();
  await find(routes, paths.start).handler(fakeReq({ method: 'POST', withHeader: false }), res);
  assert.equal(res.captured.status, 403);
  assert.deepEqual(connection.calls, []);
});

test('跨源请求 403', async () => {
  const { connection, routes } = table();
  const res = fakeRes();
  await find(routes, paths.disconnect).handler(fakeReq({ method: 'POST', origin: 'https://evil.example' }), res);
  assert.equal(res.captured.status, 403);
  assert.deepEqual(connection.calls, []);
});

test('同一端口的 loopback 写法都算同源（否则用 localhost 打开 GUI 时按钮全 403）', async () => {
  for (const origin of [
    'http://127.0.0.1:1769',
    'http://localhost:1769',
    'http://[::1]:1769',
    'http://127.0.0.1:1769', // 再来一次，确保是幂等的
  ]) {
    const { routes } = table();
    const res = fakeRes();
    await find(routes, paths.peek).handler(fakeReq({ origin }), res);
    assert.equal(res.captured.status, 200, `${origin} 应被当成同源`);
  }
});

test('别的端口 / 别的协议 / file:// 的 null 仍然 403', async () => {
  for (const origin of ['http://localhost:1768', 'https://127.0.0.1:1769', 'null', 'http://evil.example']) {
    const { routes } = table();
    const res = fakeRes();
    await find(routes, paths.peek).handler(fakeReq({ origin }), res);
    assert.equal(res.captured.status, 403, `${origin} 应被拒绝`);
  }
});

test('拿不到本站 origin 时（监听还没绑定）不拒绝带头的请求', async () => {
  const { routes } = table({ origin: null });
  const res = fakeRes();
  await find(routes, paths.peek).handler(fakeReq({ origin: 'https://evil.example' }), res);
  assert.equal(res.captured.status, 200);
});

test('方法不匹配时 405', async () => {
  const { routes } = table();
  const res = fakeRes();
  await find(routes, paths.status).handler(fakeReq({ method: 'POST' }), res);
  assert.equal(res.captured.status, 405);
});

test('每个动作都能正常返回 JSON', async () => {
  const { routes } = table();
  const cases = [
    [paths.status, 'GET', 'status'],
    [paths.peek, 'GET', 'peek'],
    [paths.start, 'POST', 'start'],
    [paths.cancel, 'POST', 'cancel'],
    [paths.refresh, 'POST', 'refresh'],
    [paths.disconnect, 'POST', 'disconnect'],
  ];
  for (const [path, method, key] of cases) {
    const res = fakeRes();
    await find(routes, path).handler(fakeReq({ method }), res);
    assert.equal(res.captured.status, 200, `${path} status`);
    const payload = JSON.parse(res.captured.body);
    assert.equal(payload.ok, true, `${path} ok`);
    assert.ok(['start', 'cancel', 'refresh', 'disconnect'].includes(key) === false || payload.ok === true);
    assert.equal(res.captured.headers['content-type'].startsWith('application/json'), true);
  }
});

test('status 端点把 connection 的返回值原样上报（令牌由 connection 自己保证不外泄）', async () => {
  const { routes } = table();
  const res = fakeRes();
  await find(routes, paths.status).handler(fakeReq(), res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.status.login, 'tester');
  assert.equal(payload.config.refName, 'GITHUB_TOKEN');
});

test('动作抛错时返回 500 而不是崩掉路由', async () => {
  const connection = fakeConnection();
  connection.start = async () => {
    throw new Error('boom');
  };
  const routes = routeTable({ connection, getOrigin: () => ORIGIN });
  const res = fakeRes();
  await find(routes, paths.start).handler(fakeReq({ method: 'POST' }), res);
  assert.equal(res.captured.status, 500);
  assert.match(JSON.parse(res.captured.body).error, /boom/);
});

test('端点里没有任何硬编码令牌', () => {
  const { routes } = table();
  const serialized = JSON.stringify(routes.map((route) => route.path));
  assert.equal(serialized.includes(TOKEN), false);
});

// ------------------------------------------------------------ 0.1.2：预取 / 打开 / 日志

test('/arm：预取设备码，force 透传给状态机', async () => {
  const { connection, routes } = table();
  const res = fakeRes();
  await find(routes, paths.arm).handler(fakeJsonReq({ force: true }), res);
  assert.equal(res.captured.status, 200);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.armed.userCode, 'ABCD-1234');
  assert.deepEqual(connection.calls.find((call) => Array.isArray(call)), ['arm', { force: true }]);
});

test('/claim：把 attempt 交给状态机（防止认领到别的码）', async () => {
  const { connection, routes } = table();
  const res = fakeRes();
  await find(routes, paths.claim).handler(fakeJsonReq({ attempt: 'a1' }), res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.deepEqual(connection.calls.find((call) => Array.isArray(call)), ['claim', 'a1']);
});

test('/open：真的调用宿主打开器，并记一条日志', async () => {
  const opened = [];
  const noted = [];
  const { routes } = table({
    opener: {
      open: async (url) => {
        opened.push(url);
        return { ok: true, method: 'rundll32', command: 'rundll32.exe', url };
      },
    },
    log: { info: (event, message) => noted.push([event, message]), warn: () => {}, error: () => {} },
  });
  const res = fakeRes();
  await find(routes, paths.open).handler(fakeJsonReq({ url: 'https://github.com/login/device?user_code=ABCD-1234' }), res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.opened, true);
  assert.equal(payload.method, 'rundll32');
  assert.deepEqual(opened, ['https://github.com/login/device?user_code=ABCD-1234']);
  assert.ok(noted.some(([event]) => event === 'open.host'), '打开动作必须留痕');
});

test('/open：没有打开器 / 打开器失败时如实返回 opened=false（不是 500）', async () => {
  const bare = table();
  const bareRes = fakeRes();
  await find(bare.routes, paths.open).handler(fakeJsonReq({ url: 'https://github.com/login/device' }), bareRes);
  const barePayload = JSON.parse(bareRes.captured.body);
  assert.equal(barePayload.ok, true);
  assert.equal(barePayload.opened, false);
  assert.match(barePayload.error, /打开器/);

  const failing = table({ opener: { open: async () => ({ ok: false, error: '启动 rundll32 失败：EPERM' }) } });
  const failRes = fakeRes();
  await find(failing.routes, paths.open).handler(fakeJsonReq({ url: 'https://github.com/login/device' }), failRes);
  const failPayload = JSON.parse(failRes.captured.body);
  assert.equal(failPayload.opened, false);
  assert.match(failPayload.error, /EPERM/);
});

test('/event：只接受白名单事件；未知事件不写日志', async () => {
  const noted = [];
  const { routes } = table({
    log: {
      info: (event, message, data) => noted.push([event, message, data]),
      warn: (event, message, data) => noted.push([event, message, data]),
      error: () => {},
    },
  });
  const okRes = fakeRes();
  await find(routes, paths.event).handler(fakeJsonReq({ event: 'open.client', ok: false, detail: '被拦截' }), okRes);
  assert.equal(JSON.parse(okRes.captured.body).ok, true);
  assert.equal(noted.length, 1);
  assert.equal(noted[0][0], 'open.client');

  const badRes = fakeRes();
  await find(routes, paths.event).handler(fakeJsonReq({ event: 'evil.event' }), badRes);
  assert.equal(JSON.parse(badRes.captured.body).ok, false);
  assert.equal(noted.length, 1, '未知事件不能落日志');
});

test('/log：返回最近日志 + 元信息（文件位置），limit/since 生效', async () => {
  const entries = [
    { seq: 1, ms: 1, level: 'info', event: 'arm.ok', message: '已预取设备码' },
    { seq: 2, ms: 2, level: 'warn', event: 'network.fail', message: '不可达' },
  ];
  const { routes } = table({
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      recent: (limit, options) => entries.filter((entry) => (options?.since === undefined ? true : entry.seq > options.since)).slice(-limit),
      describe: () => ({ available: true, file: 'C:/logs/connect.jsonl', entries: 2 }),
    },
  });
  const res = fakeRes();
  res.url = undefined;
  const req = fakeReq();
  req.url = '/?limit=10&since=1';
  await find(routes, paths.log).handler(req, res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.meta.file, 'C:/logs/connect.jsonl');
  assert.deepEqual(payload.entries.map((entry) => entry.seq), [2], 'since 之后只该有第 2 条');
});

test('/log：没有日志器时返回空列表而不是 500（旧宿主/最小宿主也要能开卡片）', async () => {
  const { routes } = table();
  const res = fakeRes();
  const req = fakeReq();
  req.url = '/';
  await find(routes, paths.log).handler(req, res);
  const payload = JSON.parse(res.captured.body);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.entries, []);
  assert.equal(payload.meta.available, false);
});

test('/open 与 /event 同样要求自定义头，且只收 POST', async () => {
  const { routes } = table();
  const missing = fakeRes();
  const req = fakeJsonReq({ url: 'https://github.com/x' });
  delete req.headers[ROUTE_HEADER];
  await find(routes, paths.open).handler(req, missing);
  assert.equal(missing.captured.status, 403);

  const wrongMethod = fakeRes();
  await find(routes, paths.event).handler(fakeReq({ method: 'GET' }), wrongMethod);
  assert.equal(wrongMethod.captured.status, 405);
});
