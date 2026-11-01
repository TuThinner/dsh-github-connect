/**
 * connection.js 的离线集成测试：用假的 credentials seam 和假的 engine 驱动完整状态机，
 * 不联网、不依赖 DSH。
 *
 * 运行（在仓库根目录）：
 *   node --test --test-isolation=none test/connection.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createConnection } from '../lib/connection.js';

const TOKEN = 'gho_FAKE_TOKEN_VALUE_1234567890';

function baseConfig(overrides = {}) {
  return {
    refName: 'GITHUB_TOKEN',
    scopes: 'repo read:org',
    flow: 'auto',
    clientId: 'cid',
    clientSecret: '',
    githubHost: 'github.com',
    ipCandidates: ['10.0.0.1'],
    callbackPort: 8919,
    requestTimeoutMs: 1000,
    ...overrides,
  };
}

function fakeCredentials(initial = {}) {
  const values = new Map(Object.entries(initial));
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

function fakeEngine({ verify = async () => ({ ok: true, login: 'tester', scopes: 'repo' }), poll, callback } = {}) {
  const calls = [];
  return {
    calls,
    createTransport: (options) => {
      calls.push(['createTransport', options.host]);
      return { host: options.host };
    },
    requestDeviceCode: async () => {
      calls.push(['requestDeviceCode']);
      return {
        deviceCode: 'device-code',
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        authorizeUrl: 'https://github.com/login/device?user_code=ABCD-1234',
        expiresIn: 899,
        interval: 5,
      };
    },
    pollForToken: async (_transport, options) => {
      calls.push(['pollForToken']);
      if (poll !== undefined) return poll(options);
      return { ok: true, token: TOKEN };
    },
    verifyToken: async (_transport, token) => {
      calls.push(['verifyToken', token === TOKEN ? 'expected' : 'unexpected']);
      return verify(token);
    },
    startCallbackFlow: async (options) => {
      calls.push(['startCallbackFlow']);
      return callback === undefined ? { ok: true, token: TOKEN } : callback(options);
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('没有令牌时状态是未连接', async () => {
  const connection = createConnection({ config: baseConfig(), credentials: fakeCredentials(), engine: fakeEngine() });
  const status = await connection.warmup();
  assert.equal(status.connected, false);
});

test('已有令牌时 warmup 会校验身份', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const connection = createConnection({ config: baseConfig(), credentials, engine: fakeEngine() });
  const status = await connection.warmup();
  assert.deepEqual(
    { connected: status.connected, login: status.login, scopes: status.scopes },
    { connected: true, login: 'tester', scopes: 'repo' },
  );
});

test('引擎把权限报成数组时归一化成可读字符串', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const engine = fakeEngine({ verify: async () => ({ ok: true, login: 'tester', scopes: ['repo', 'read:org'] }) });
  const connection = createConnection({ config: baseConfig(), credentials, engine });
  const status = await connection.warmup();
  assert.equal(status.scopes, 'repo, read:org');
});

test('令牌失效时状态为未连接且带错误说明', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: 'stale' });
  const engine = fakeEngine({ verify: async () => ({ ok: false, detail: 'HTTP 401' }) });
  const connection = createConnection({ config: baseConfig(), credentials, engine });
  const status = await connection.warmup();
  assert.equal(status.connected, false);
  assert.equal(status.verified, false);
  assert.match(status.error, /401/);
});

// 现场回归：卡片的「授权成功 → 退出再进就变未连接」。
// 真凶不是没写进凭据库（那份写成功了），而是校验被一个错 vhost 入口的 301 截胡，
// 而旧的 refresh() 把「没校验上」当成「未连接」。
test('校验只回 3xx（错 vhost）时不算掉线：令牌在、状态保持已连接但标记未校验', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const engine = fakeEngine({ verify: async () => ({ ok: false, detail: 'HTTP 301' }) });
  const connection = createConnection({ config: baseConfig(), credentials, engine });

  const status = await connection.warmup();
  assert.equal(status.connected, true, '301 不是「令牌失效」，不能翻回未连接');
  assert.equal(status.verified, false);
  assert.match(status.error, /没能校验/);

  // 反复读状态也不能自己翻回去（用户看到的就是这个抖动）。
  const again = await connection.status();
  assert.equal(again.connected, true);
  assert.equal(again.verified, false);
});

test('校验遇到网络失败时同样不算掉线', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const engine = fakeEngine({ verify: async () => ({ ok: false, detail: 'getaddrinfo ETIMEDOUT' }) });
  const connection = createConnection({ config: baseConfig(), credentials, engine });
  const status = await connection.warmup();
  assert.equal(status.connected, true);
  assert.equal(status.verified, false);
});

test('校验过身份后，后续 3xx 抖动会沿用上一次的身份显示', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  let mode = 'ok';
  const engine = fakeEngine({
    verify: async () => (mode === 'ok' ? { ok: true, login: 'tester', scopes: ['repo'] } : { ok: false, detail: 'HTTP 301' }),
  });
  const connection = createConnection({ config: baseConfig(), credentials, engine });
  assert.equal((await connection.refresh()).verified, true);

  mode = 'redirect';
  const status = await connection.refresh();
  assert.equal(status.connected, true);
  assert.equal(status.verified, false);
  assert.equal(status.login, 'tester', '不该把已知身份抹掉');
  assert.equal(status.scopes, 'repo');
});

test('api 主机的备用入口与 github 主机分开（错 vhost 的根因）', async () => {
  const transports = [];
  const engine = {
    ...fakeEngine(),
    createTransport: (options) => {
      transports.push(options);
      return { host: options.host };
    },
  };
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const connection = createConnection({
    config: baseConfig({ ipCandidates: ['10.0.0.1'], apiIpCandidates: ['10.9.9.9'] }),
    credentials,
    engine,
  });
  await connection.refresh();
  await connection.start();
  await tick();

  const api = transports.find((entry) => entry.host === 'api.github.com');
  const github = transports.find((entry) => entry.host === 'github.com');
  assert.deepEqual(api.ipCandidates, ['10.9.9.9'], 'api 主机只能用它自己的列表');
  assert.deepEqual(github.ipCandidates, ['10.0.0.1'], 'github 主机用 github 的列表');
});

test('api 主机默认不套任何备用 IP（默认配置下只直连）', async () => {
  const transports = [];
  const engine = { ...fakeEngine(), createTransport: (options) => (transports.push(options), { host: options.host }) };
  const connection = createConnection({
    config: { refName: 'GITHUB_TOKEN' },
    credentials: fakeCredentials({ GITHUB_TOKEN: TOKEN }),
    engine,
  });
  await connection.refresh();
  const api = transports.find((entry) => entry.host === 'api.github.com');
  assert.deepEqual(api.ipCandidates, []);
  assert.ok(api.ipCandidates.length < Object.keys(api).length);
});

test('开授权失败不会把已知的连接状态冲掉', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const engine = {
    ...fakeEngine(),
    requestDeviceCode: async () => {
      throw new Error('read ECONNRESET');
    },
  };
  const connection = createConnection({ config: baseConfig(), credentials, engine });
  assert.equal((await connection.refresh()).connected, true);

  const started = await connection.start();
  assert.equal(started.ok, false);
  assert.match(started.error, /ECONNRESET/);
  const status = await connection.peek();
  assert.equal(status.connected, true, 'start 失败 ≠ 已断开');
  assert.match(status.error, /无法开始授权/);
});

test('设备流：start 给出用户码，轮询成功后写入凭据并变为已连接', async () => {
  const credentials = fakeCredentials();
  const engine = fakeEngine();
  const connection = createConnection({ config: baseConfig(), credentials, engine });

  const started = await connection.start();
  assert.equal(started.ok, true);
  assert.equal(started.flow, 'device');
  assert.equal(started.pending.userCode, 'ABCD-1234');
  assert.match(started.pending.authorizeUrl, /user_code=ABCD-1234/);

  await tick();
  assert.deepEqual(credentials.calls, [['set', 'GITHUB_TOKEN']]);
  assert.equal(credentials.values.get('GITHUB_TOKEN'), TOKEN);

  const status = await connection.status();
  assert.equal(status.connected, true);
  assert.equal(status.login, 'tester');
  assert.equal(status.pending, undefined);
});

test('授权进行中重复 start 会复用同一次', async () => {
  const pendingResolvers = [];
  const engine = fakeEngine({
    poll: () =>
      new Promise((resolve) => {
        pendingResolvers.push(resolve);
      }),
  });
  const connection = createConnection({ config: baseConfig(), credentials: fakeCredentials(), engine });

  const first = await connection.start();
  const second = await connection.start();
  assert.equal(first.pending.userCode, 'ABCD-1234');
  assert.equal(second.reused, true);
  assert.equal(second.pending.userCode, 'ABCD-1234');
  assert.equal(engine.calls.filter(([name]) => name === 'requestDeviceCode').length, 1);

  for (const resolve of pendingResolvers) resolve({ ok: true, token: TOKEN });
  await tick();
});

test('取消会中止轮询，且不写入凭据', async () => {
  const credentials = fakeCredentials();
  const engine = fakeEngine({
    poll: (options) =>
      new Promise((resolve) => {
        options.signal.addEventListener('abort', () => resolve({ ok: false, reason: 'aborted' }), { once: true });
      }),
  });
  const connection = createConnection({ config: baseConfig(), credentials, engine });

  await connection.start();
  const cancelled = connection.cancel();
  assert.equal(cancelled.cancelled, true);
  await tick();

  assert.deepEqual(credentials.calls, []);
  const status = await connection.status();
  assert.equal(status.pending, undefined);
  assert.equal(status.connected, false);
});

test('设备码过期时记下失败原因', async () => {
  const connection = createConnection({
    config: baseConfig(),
    credentials: fakeCredentials(),
    engine: fakeEngine({ poll: async () => ({ ok: false, reason: 'expired' }) }),
  });
  await connection.start();
  await tick();
  const status = await connection.status();
  assert.equal(status.connected, false);
  assert.match(status.error, /expired/);
});

test('断开删除凭据引用', async () => {
  const credentials = fakeCredentials({ GITHUB_TOKEN: TOKEN });
  const connection = createConnection({ config: baseConfig(), credentials, engine: fakeEngine() });

  await connection.warmup();
  assert.equal((await connection.status()).connected, true);

  assert.deepEqual(await connection.disconnect(), { ok: true });
  assert.deepEqual(credentials.calls.at(-1), ['unset', 'GITHUB_TOKEN']);
  assert.equal((await connection.status()).connected, false);
});

test('flow=callback 但没有 clientSecret 时回退为设备流', async () => {
  const connection = createConnection({
    config: baseConfig({ flow: 'callback' }),
    credentials: fakeCredentials(),
    engine: fakeEngine(),
  });
  assert.equal(connection.configSummary().effectiveFlow, 'device');
  const started = await connection.start();
  assert.equal(started.flow, 'device');
  await tick();
});

test('flow=callback 且有 clientSecret 时走本地回调', async () => {
  const credentials = fakeCredentials();
  const engine = fakeEngine({
    // 真实引擎的 onWaiting 一定晚于第一个 await（server.listen 的绑定是异步的），
    // 这里刻意异步回调，防止再把「晚一步」写成空 pending。
    callback: async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      options.onWaiting({ authorizeUrl: 'https://github.com/login/oauth/authorize?client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A8919%2Fcallback', expiresAt: Date.now() + 60_000 });
      return { ok: true, token: TOKEN };
    },
  });
  const connection = createConnection({
    config: baseConfig({ flow: 'callback', clientSecret: 'secret' }),
    credentials,
    engine,
  });

  assert.equal(connection.configSummary().effectiveFlow, 'callback');
  const started = await connection.start();
  assert.equal(started.ok, true);
  assert.equal(started.flow, 'callback');
  assert.match(started.pending.authorizeUrl, /login\/oauth\/authorize/);
  assert.equal(connection.configSummary().hasClientSecret, true);

  await tick();
  assert.equal(credentials.values.get('GITHUB_TOKEN'), TOKEN);
});

test('本地回调服务起不来时 start 返回失败而不是挂住', async () => {
  const connection = createConnection({
    config: baseConfig({ flow: 'callback', clientSecret: 'secret' }),
    credentials: fakeCredentials(),
    engine: fakeEngine({ callback: async () => ({ ok: false, reason: 'error', detail: 'EADDRINUSE' }) }),
  });
  const started = await connection.start();
  assert.equal(started.ok, false);
  assert.match(started.error, /EADDRINUSE|本地回调服务未能启动/);
});

test('令牌永远不会出现在对外返回值里', async () => {
  const credentials = fakeCredentials();
  const connection = createConnection({ config: baseConfig(), credentials, engine: fakeEngine() });

  const payloads = [
    connection.configSummary(),
    await connection.status(),
    await connection.start(),
  ];
  await tick();
  payloads.push(await connection.status(), await connection.refresh());

  const serialized = JSON.stringify(payloads);
  assert.equal(serialized.includes(TOKEN), false);
  assert.equal(serialized.includes('clientSecret'), false);
});
