/**
 * 端到端测试：真引擎（lib/oauth.js）+ 真状态机（lib/connection.js）+ 真端点（lib/routes.js）
 * 打一个假的 GitHub（本机 http 服务器）。全程离线、不碰 profile、不联网。
 *
 * 这是「重启客户端之前能拿到的最强验证」：除了 DSH 自身的装载与渲染，链路上每一环都是真的。
 *
 * 运行：node --test --test-isolation=none test/e2e.test.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createConnection } from '../lib/connection.js';
import * as engine from '../lib/oauth.js';
import { ROUTE_HEADER, routeTable } from '../lib/routes.js';

const TOKEN = 'gho_E2E_FAKE_TOKEN_abcdefghijklmnop';
const ORIGIN = 'http://127.0.0.1:1769';

/** 假 GitHub：设备码端点、令牌端点、/user。 */
async function startFakeGitHub() {
  const state = { deviceCodeCalls: 0, deviceTokenCalls: 0, codeExchanges: 0 };
  let base = '';

  const server = http.createServer((req, res) => {
    const send = (payload, headers = {}) => {
      const body = JSON.stringify(payload);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
      res.end(body);
    };

    if (req.method === 'POST' && req.url === '/login/device/code') {
      state.deviceCodeCalls += 1;
      send({
        device_code: 'device-code-1',
        user_code: 'WXYZ-9876',
        verification_uri: `${base}/login/device`,
        expires_in: 60,
        interval: 1,
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/login/oauth/access_token') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const fields = new URLSearchParams(raw);
        if (fields.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
          state.deviceTokenCalls += 1;
          if (state.deviceTokenCalls === 1) {
            send({ error: 'authorization_pending' });
            return;
          }
          send({ access_token: TOKEN, token_type: 'bearer', scope: 'repo read:org' });
          return;
        }
        state.codeExchanges += 1;
        assert.equal(fields.get('code'), 'CODE-FROM-REDIRECT');
        assert.equal(fields.get('client_secret'), 'e2e-secret');
        send({ access_token: TOKEN, token_type: 'bearer', scope: 'repo read:org' });
      });
      return;
    }

    if (req.method === 'GET' && req.url === '/user') {
      send({ login: 'e2e-user', id: 42 }, { 'x-oauth-scopes': 'repo, read:org' });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  return {
    state,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function fakeCredentials() {
  const values = new Map();
  const calls = [];
  return {
    calls,
    values,
    resolve: async (ref) => (values.has(ref) ? { value: values.get(ref), source: 'file' } : undefined),
    set: async (ref, value) => {
      calls.push(['set', ref]);
      values.set(ref, value);
    },
    unset: async (ref) => {
      calls.push(['unset', ref]);
      values.delete(ref);
    },
  };
}

function ignoreLogger() {
  const lines = [];
  return {
    lines,
    info: (message, ...args) => lines.push(['info', String(message)]),
    warn: (message, ...args) => lines.push(['warn', String(message)]),
  };
}

/** 直接驱动路由处理器，记录状态码与 JSON 响应。 */
function callRoute(routes, path, method = 'GET') {
  const route = routes.find((entry) => entry.path === path);
  assert.ok(route, `route ${path} missing`);
  const captured = { status: undefined, body: undefined };
  const res = {
    writeHead(status) {
      captured.status = status;
    },
    end(body) {
      captured.body = body;
    },
  };
  return Promise.resolve(route.handler({ method, headers: { [ROUTE_HEADER]: '1', origin: ORIGIN } }, res)).then(() => {
    captured.json = captured.body === undefined ? undefined : JSON.parse(captured.body);
    return captured;
  });
}

async function waitFor(predicate, { timeoutMs = 15_000, stepMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error('waitFor 超时');
}

function configFor(fakePort, overrides = {}) {
  return {
    refName: 'GITHUB_TOKEN',
    scopes: 'repo read:org',
    flow: 'device',
    clientId: 'client-id-e2e',
    clientSecret: '',
    githubHost: '127.0.0.1',
    githubProtocol: 'http',
    githubPort: fakePort,
    apiHost: '127.0.0.1',
    ipCandidates: [],
    callbackPort: 0,
    requestTimeoutMs: 8_000,
    ...overrides,
  };
}

test('端到端（设备流）：start → 轮询换令牌 → 写入凭据 → 状态与端点一致', async () => {
  const fake = await startFakeGitHub();
  try {
    const credentials = fakeCredentials();
    const logger = ignoreLogger();
    const connection = createConnection({ config: configFor(fake.port), credentials, engine, logger });
    const routes = routeTable({ connection, getOrigin: () => ORIGIN });

    // 起点：未连接
    const before = await callRoute(routes, '/dsh-github-connect/status');
    assert.equal(before.status, 200);
    assert.equal(before.json.status.connected, false);

    // 申请设备码：拿到用户码与带了预填参数的授权地址
    const started = await callRoute(routes, '/dsh-github-connect/start', 'POST');
    assert.equal(started.json.ok, true);
    assert.equal(started.json.flow, 'device');
    assert.equal(started.json.pending.userCode, 'WXYZ-9876');
    assert.match(started.json.pending.authorizeUrl, /\/login\/device\?user_code=WXYZ-9876$/);
    assert.equal(fake.state.deviceCodeCalls, 1);

    // 后台轮询：第一次 authorization_pending，第二次成功 → 令牌进凭据库
    await waitFor(async () => credentials.values.get('GITHUB_TOKEN') === TOKEN);
    assert.ok(fake.state.deviceTokenCalls >= 2, `令牌端点应被轮询多次，实际 ${fake.state.deviceTokenCalls}`);

    const after = await callRoute(routes, '/dsh-github-connect/status');
    assert.equal(after.json.status.connected, true);
    assert.equal(after.json.status.login, 'e2e-user');
    assert.equal(after.json.status.scopes, 'repo, read:org');
    assert.equal(after.json.status.pending, undefined);
    assert.equal(after.json.config.refName, 'GITHUB_TOKEN');
    assert.equal(after.json.config.effectiveFlow, 'device');

    // 令牌不外泄：端点响应里不许出现
    assert.equal(JSON.stringify(after.json).includes(TOKEN), false);
    assert.equal(JSON.stringify(logger.lines).includes(TOKEN), false);

    // 断开：凭据引用被删除
    const disconnected = await callRoute(routes, '/dsh-github-connect/disconnect', 'POST');
    assert.equal(disconnected.json.ok, true);
    assert.deepEqual(credentials.calls.at(-1), ['unset', 'GITHUB_TOKEN']);
    const final = await callRoute(routes, '/dsh-github-connect/peek');
    assert.equal(final.json.status.connected, false);
  } finally {
    await fake.close();
  }
});

test('端到端（本地回调）：start 返回真实 redirect_uri，回调后自动写入凭据', async () => {
  const fake = await startFakeGitHub();
  try {
    const credentials = fakeCredentials();
    const logger = ignoreLogger();
    const connection = createConnection({
      config: configFor(fake.port, { flow: 'callback', clientSecret: 'e2e-secret' }),
      credentials,
      engine,
      logger,
    });
    const routes = routeTable({ connection, getOrigin: () => ORIGIN });

    const started = await callRoute(routes, '/dsh-github-connect/start', 'POST');
    assert.equal(started.json.ok, true, JSON.stringify(started.json));
    assert.equal(started.json.flow, 'callback');
    const pending = started.json.pending;
    assert.ok(pending !== undefined, 'start 必须等到本地服务就绪再返回（否则 redirect_uri 的端口是错的）');
    assert.equal(pending.userCode, '');

    const authorize = new URL(pending.authorizeUrl);
    const redirect = new URL(authorize.searchParams.get('redirect_uri'));
    assert.equal(redirect.hostname, '127.0.0.1', '回调必须落在回环地址上');
    assert.equal(authorize.searchParams.get('client_id'), 'client-id-e2e');
    assert.ok(authorize.searchParams.get('state') !== null, '授权地址必须带 state');

    // 扮演浏览器：命中回调地址，把授权码交给插件的本地服务
    const callbackUrl = `${redirect.toString()}?code=CODE-FROM-REDIRECT&state=${authorize.searchParams.get('state')}`;
    const callback = await fetch(callbackUrl);
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /dsh-github-connect|关闭|close/i);

    await waitFor(async () => credentials.values.get('GITHUB_TOKEN') === TOKEN);
    assert.equal(fake.state.codeExchanges, 1);
    assert.equal(connection.peek().connected, true);
    assert.equal(connection.peek().login, 'e2e-user');
    assert.equal(connection.peek().pending, undefined);
    assert.equal(JSON.stringify(logger.lines).includes(TOKEN), false);

    // 授权结束后本地服务必须关闭
    await waitFor(
      async () => {
        try {
          await fetch(callbackUrl);
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 5_000 },
    );
  } finally {
    await fake.close();
  }
});

test('端到端（取消）：授权中途取消后凭据不写、状态回到未连接', async () => {
  const fake = await startFakeGitHub();
  try {
    const credentials = fakeCredentials();
    const connection = createConnection({ config: configFor(fake.port), credentials, engine, logger: ignoreLogger() });
    const routes = routeTable({ connection, getOrigin: () => ORIGIN });

    const started = await callRoute(routes, '/dsh-github-connect/start', 'POST');
    assert.equal(started.json.ok, true);
    const cancelled = await callRoute(routes, '/dsh-github-connect/cancel', 'POST');
    assert.equal(cancelled.json.cancelled, true);

    // 给轮询线程一点时间，确认它确实没有再写凭据
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.deepEqual(credentials.calls, []);
    assert.equal(connection.peek().connected, false);
    assert.equal(connection.peek().pending, undefined);
  } finally {
    await fake.close();
  }
});

test('端到端（网络坏掉）：GitHub 连不上时给出结构化错误，不抛不挂', async () => {
  const credentials = fakeCredentials();
  const connection = createConnection({
    // 指向一个没人监听的端口
    config: configFor(9, { requestTimeoutMs: 1_500 }),
    credentials,
    engine,
    logger: ignoreLogger(),
  });
  const routes = routeTable({ connection, getOrigin: () => ORIGIN });
  const started = await callRoute(routes, '/dsh-github-connect/start', 'POST');
  assert.equal(started.json.ok, false);
  assert.equal(typeof started.json.error, 'string');
  const status = await callRoute(routes, '/dsh-github-connect/status');
  assert.equal(status.json.status.connected, false);
  assert.equal(typeof status.json.status.error, 'string');
});
