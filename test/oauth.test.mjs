/**
 * dsh-github-connect / oauth 引擎的单元测试。
 *
 * 完全离线：所有网络交互都打到本进程内起的 `node:http` 假 GitHub。
 * 运行（在仓库根目录下）：
 *   node --test --test-isolation=none test/oauth.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  createTransport,
  requestDeviceCode,
  pollForToken,
  verifyToken,
  startCallbackFlow,
  buildAuthorizeUrl,
  maskSecret,
  scrubSecrets,
  parseScopes,
  DEFAULT_CLIENT_ID,
} from '../lib/oauth.js';

const DEVICE_CODE_RESPONSE = {
  device_code: 'dev-code-0001',
  user_code: 'WXYZ-1234',
  verification_uri: 'https://github.com/login/device',
  expires_in: 899,
  interval: 5,
};

const DEVICE_TOKEN = 'gho_deviceTokenPlaceholder000000000000';
const CALLBACK_TOKEN = 'gho_callbackTokenPlaceholder0000000000';

/** 收请求的假 GitHub。 */
async function startFakeGitHub(options = {}) {
  const requests = [];
  const tokenQueue = [...(options.tokenResponses ?? [{ access_token: DEVICE_TOKEN, token_type: 'bearer', scope: 'repo' }])];

  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        form: Object.fromEntries(new URLSearchParams(body)),
        at: Date.now(),
      };
      requests.push(entry);
      const sendJson = (status, payload, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && req.url === '/login/device/code') {
        sendJson(200, options.deviceCode ?? DEVICE_CODE_RESPONSE);
        return;
      }
      if (req.method === 'POST' && req.url === '/login/oauth/access_token') {
        const next = tokenQueue.length > 1 ? tokenQueue.shift() : tokenQueue[0];
        sendJson(200, next);
        return;
      }
      if (req.method === 'GET' && req.url === '/user') {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/, '');
        const accepted = token.length > 0 && (options.validToken === undefined || token === options.validToken);
        if (!accepted) {
          sendJson(401, { message: 'Requires authentication' });
          return;
        }
        sendJson(200, options.user ?? { login: 'octocat', id: 583231 }, {
          'x-oauth-scopes': options.userScopes ?? 'repo, read:org',
        });
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/login/oauth/authorize')) {
        const url = new URL(req.url, 'http://127.0.0.1');
        const redirectUri = url.searchParams.get('redirect_uri');
        const stateParam = options.authorizeState ?? url.searchParams.get('state');
        const code = options.authorizeCode ?? 'fake-callback-code';
        res.writeHead(302, { location: `${redirectUri}?code=${code}&state=${stateParam}` });
        res.end();
        return;
      }
      sendJson(404, { message: 'not found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    tokenRequests: () => requests.filter((r) => r.url === '/login/oauth/access_token'),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** 取一个「当前没有人监听」的端口，用来模拟不可用入口。 */
async function getClosedPort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** 起一个「接受连接后立刻断开」的入口，用来模拟 ECONNRESET。 */
async function startResetServer() {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** 传输层工厂：指向假服务器（http）。 */
function fakeTransport(fake, extra = {}) {
  return createTransport({
    host: '127.0.0.1',
    protocol: 'http:',
    port: fake.port,
    ipCandidates: [],
    timeoutMs: 3000,
    ...extra,
  });
}

/** 收集日志的辅助件。 */
function logCollector() {
  const lines = [];
  const log = (message, meta) => lines.push(meta === undefined ? String(message) : `${message} ${JSON.stringify(meta)}`);
  return { lines, log };
}

// ---------------------------------------------------------------- 纯函数

test('buildAuthorizeUrl：只能靠 ?user_code= 尽力预填（GitHub 无 verification_uri_complete）', () => {
  assert.equal(
    buildAuthorizeUrl('https://github.com/login/device', 'WXYZ-1234'),
    'https://github.com/login/device?user_code=WXYZ-1234',
  );
  assert.equal(
    buildAuthorizeUrl('https://github.com/login/device?x=1', 'A B'),
    'https://github.com/login/device?x=1&user_code=A%20B',
  );
  assert.equal(buildAuthorizeUrl('', 'X'), '');
});

test('parseScopes / maskSecret / scrubSecrets：权限解析与令牌遮蔽', () => {
  assert.deepEqual(parseScopes('repo, read:org'), ['repo', 'read:org']);
  assert.deepEqual(parseScopes(undefined), []);
  assert.deepEqual(parseScopes(''), []);

  const masked = maskSecret(DEVICE_TOKEN);
  assert.ok(masked.startsWith('gho_'));
  assert.ok(!masked.includes(DEVICE_TOKEN));
  assert.equal(maskSecret(null), '(none)');
  assert.equal(maskSecret('abc'), '***(3 chars)');

  const scrubbed = scrubSecrets(`Authorization failed for ${DEVICE_TOKEN} (bad)`);
  assert.ok(!scrubbed.includes(DEVICE_TOKEN));
  assert.ok(scrubbed.includes('bad'));
});

// ---------------------------------------------------------------- 传输层

test('createTransport：直连成功时 describe() 报告 direct 入口', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const transport = fakeTransport(fake);

  assert.equal(transport.describe().mode, 'unknown');
  assert.equal(transport.describe().endpoint, `http://127.0.0.1:${fake.port}`);

  const response = await transport.post('/login/device/code', { client_id: 'cid', scope: 'repo' });
  assert.equal(response.status, 200);
  assert.equal(response.json.user_code, 'WXYZ-1234');
  assert.equal(typeof response.body, 'string');

  const described = transport.describe();
  assert.equal(described.mode, 'direct');
  assert.equal(described.lastEntry.mode, 'direct');
  assert.equal(described.attempts.length, 1);
  assert.equal(described.attempts[0].ok, true);
});

test('createTransport：直连 DNS 失败时逐个回退到备用 IP（第一个不可用、第二个可用）', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const deadPort = await getClosedPort();
  const logs = logCollector();

  const transport = createTransport({
    host: 'github.invalid', // 永远解析不出来的逻辑主机
    protocol: 'http:',
    port: fake.port,
    ipCandidates: [`127.0.0.1:${deadPort}`, `127.0.0.1:${fake.port}`],
    timeoutMs: 800,
    log: logs.log,
  });

  const response = await transport.post('/login/device/code', { client_id: 'cid' });
  assert.equal(response.status, 200);
  assert.equal(response.json.device_code, 'dev-code-0001');

  const described = transport.describe();
  assert.equal(described.mode, 'ip-fallback');
  assert.equal(described.lastEntry.host, `127.0.0.1:${fake.port}`);
  assert.equal(described.attempts.length, 3);
  assert.equal(described.attempts[0].mode, 'direct');
  // 逻辑主机名解析失败：本机 DNS 对未知域名既可能直接 ENOTFOUND、也可能返回黑洞地址后 ETIMEDOUT
  assert.ok(
    ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(described.attempts[0].code),
    `直连失败码应为 DNS/超时类，实际 ${described.attempts[0].code}`,
  );
  assert.equal(described.attempts[1].code, 'ECONNREFUSED');
  assert.equal(described.attempts[1].host, `127.0.0.1:${deadPort}`);
  assert.equal(described.attempts[2].ok, true);
  assert.ok(logs.lines.length >= 2);
});

test('createTransport：「TCP 通但答 404」的边缘节点不能截胡能答 200 的入口', async (t) => {
  // 复现真实故障：顺序回退时，先连上的边缘节点回 404 就被当成答案返回，
  // 明明后面有能答 200 的入口也走不到（实测 GitHub 边缘节点就会这样）。
  const good = await startFakeGitHub();
  t.after(() => good.close());
  const edge = http.createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => edge.close(resolve)));
  const edgePort = edge.address().port;

  const transport = createTransport({
    host: 'github.invalid',
    protocol: 'http:',
    port: good.port,
    ipCandidates: [`127.0.0.1:${edgePort}`, `127.0.0.1:${good.port}`],
    timeoutMs: 2000,
  });

  const response = await transport.post('/login/device/code', { client_id: 'cid' });
  assert.equal(response.status, 200, '404 边缘节点不能成为最终答案');
  assert.equal(response.json.device_code, 'dev-code-0001');

  const described = transport.describe();
  assert.equal(described.mode, 'ip-fallback');
  assert.equal(described.lastEntry.host, `127.0.0.1:${good.port}`);
});

// 现场回归：api.github.com 的令牌校验曾被一个「TCP 通、只回 301」的错 vhost 入口永久截胡。
// 两个修法各有测试：① 3xx 不能记成赢家；② 表头里的入口回 3xx 时要继续试别人。
test('createTransport：回 301 的备用入口不会被记成赢家（否则会永久截胡后续请求）', async (t) => {
  const good = await startFakeGitHub();
  t.after(() => good.close());
  const redirect = http.createServer((_req, res) => {
    res.writeHead(301, { location: 'https://example.invalid/' });
    res.end();
  });
  await new Promise((resolve) => redirect.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => redirect.close(resolve)));
  const redirectPort = redirect.address().port;

  // 第一次：场上只有「只回 301」的入口，301 就是这次能得到的最好答案（诚实返回）……
  const first = createTransport({
    host: 'github.redirect.test',
    protocol: 'http:',
    port: good.port,
    ipCandidates: [`127.0.0.1:${redirectPort}`],
    timeoutMs: 2000,
  });
  assert.equal((await first.post('/login/device/code', { client_id: 'cid' })).status, 301);

  // ……但它不该被记住：同一个 endpoint 下一次请求要多给一个能答 200 的入口，必须走到它。
  const second = createTransport({
    host: 'github.redirect.test',
    protocol: 'http:',
    port: good.port,
    ipCandidates: [`127.0.0.1:${redirectPort}`, `127.0.0.1:${good.port}`],
    timeoutMs: 2000,
  });
  const response = await second.post('/login/device/code', { client_id: 'cid' });
  assert.equal(response.status, 200, '301 入口不能成为最终答案');
  assert.equal(response.json.device_code, 'dev-code-0001');
  assert.equal(second.describe().lastEntry.host, `127.0.0.1:${good.port}`);
});

test('createTransport：记住的入口变坏成 301 时，自动改试别的入口而不是把 301 交出去', async (t) => {
  const good = await startFakeGitHub();
  t.after(() => good.close());
  let mode = 'ok';
  const flaky = http.createServer((_req, res) => {
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(DEVICE_CODE_RESPONSE));
      return;
    }
    res.writeHead(301, { location: 'https://example.invalid/' });
    res.end();
  });
  await new Promise((resolve) => flaky.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => flaky.close(resolve)));
  const flakyPort = flaky.address().port;

  const host = 'github.flaky.test';
  const options = { host, protocol: 'http:', port: good.port, timeoutMs: 2000 };
  const first = createTransport({ ...options, ipCandidates: [`127.0.0.1:${flakyPort}`] });
  assert.equal((await first.post('/login/device/code', { client_id: 'cid' })).status, 200, '第一次是好的，会被记住');

  mode = 'redirect';
  const second = createTransport({ ...options, ipCandidates: [`127.0.0.1:${flakyPort}`, `127.0.0.1:${good.port}`] });
  const response = await second.post('/login/device/code', { client_id: 'cid' });
  assert.equal(response.status, 200, '记住的入口回 301 时要跳过它');
  assert.equal(second.describe().lastEntry.host, `127.0.0.1:${good.port}`);
  assert.ok(
    second.describe().attempts.some((entry) => entry.ok === false && entry.code === 'HTTP 301'),
    '跳过的 301 应记在 attempts 里，便于排查',
  );
});

test('createTransport：记住上次成功的备用入口，下一次直接打它', async (t) => {
  const good = await startFakeGitHub();
  t.after(() => good.close());
  let edgeHits = 0;
  const edge = http.createServer((_req, res) => {
    edgeHits += 1;
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => edge.close(resolve)));

  const transport = createTransport({
    // 独立逻辑主机：记忆是模块作用域且按 endpoint 分键的，换个主机名避免串台。
    host: 'github.remember.test',
    protocol: 'http:',
    port: good.port,
    ipCandidates: [`127.0.0.1:${edge.address().port}`, `127.0.0.1:${good.port}`],
    timeoutMs: 2000,
  });

  const first = await transport.post('/login/device/code', { client_id: 'cid' });
  assert.equal(first.status, 200);
  const edgeHitsAfterFirst = edgeHits;

  const second = await transport.post('/login/device/code', { client_id: 'cid' });
  assert.equal(second.status, 200);
  assert.equal(edgeHits, edgeHitsAfterFirst, '第二次不该再碰那个 404 节点');
  assert.equal(transport.describe().attempts.length, 1, '第二次只试一个入口');
  assert.equal(transport.describe().attempts[0].ok, true);
});

test('createTransport：ECONNRESET 也触发 IP 回退，且换入口时保持 Host 为逻辑主机', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const reset = await startResetServer();
  t.after(() => reset.close());

  const transport = createTransport({
    host: 'github.invalid',
    protocol: 'http:',
    port: fake.port,
    ipCandidates: [`127.0.0.1:${reset.port}`, `127.0.0.1:${fake.port}`],
    timeoutMs: 800,
  });

  const response = await transport.get('/user', { accept: 'application/json' });
  assert.equal(response.status, 401); // 假服务器要求 Bearer
  assert.equal(transport.describe().mode, 'ip-fallback');
  const seen = fake.requests.at(-1);
  assert.equal(seen.headers.host, `github.invalid:${fake.port}`);
});

test('createTransport：全部入口失败时返回结构化错误而不是抛异常', async () => {
  const deadA = await getClosedPort();
  const deadB = await getClosedPort();
  const transport = createTransport({
    host: '127.0.0.1',
    protocol: 'http:',
    port: deadA,
    ipCandidates: [`127.0.0.1:${deadB}`],
    timeoutMs: 1000,
  });

  const response = await transport.get('/user', {});
  assert.ok(response.error, '应返回 { error }');
  assert.equal(response.status, undefined);
  assert.equal(response.error.code, 'ECONNREFUSED');
  assert.equal(response.error.attempts.length, 2);
  assert.ok(response.error.attempts.every((a) => a.ok === false));
  assert.equal(transport.describe().mode, 'unknown');
});

// ---------------------------------------------------------------- 设备流

test('requestDeviceCode：请求体与返回字段对齐 GitHub 实测响应', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const transport = fakeTransport(fake);

  const device = await requestDeviceCode(transport, { clientId: 'cid-123', scope: 'repo read:org' });

  const sent = fake.requests.find((r) => r.url === '/login/device/code');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.form.client_id, 'cid-123');
  assert.equal(sent.form.scope, 'repo read:org');
  assert.equal(sent.form.grant_type, undefined);
  assert.match(sent.headers['content-type'], /application\/x-www-form-urlencoded/);

  assert.equal(device.deviceCode, 'dev-code-0001');
  assert.equal(device.userCode, 'WXYZ-1234');
  assert.equal(device.verificationUri, 'https://github.com/login/device');
  assert.equal(device.authorizeUrl, 'https://github.com/login/device?user_code=WXYZ-1234');
  assert.equal(device.expiresIn, 899);
  assert.equal(device.interval, 5);
  assert.equal(device.raw.verification_uri_complete, undefined);
});

test('requestDeviceCode：缺少 scope 时不下发 scope 字段，且 clientId 可覆盖默认值', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  assert.equal(DEFAULT_CLIENT_ID, '178c6fc778ccc68e1d6a');

  await requestDeviceCode(fakeTransport(fake), { clientId: 'custom-client' });
  const sent = fake.requests.at(-1);
  assert.equal(sent.form.client_id, 'custom-client');
  assert.equal(sent.form.scope, undefined);
});

test('requestDeviceCode：传输失败时抛 OAuthError 且带 attempts', async () => {
  const dead = await getClosedPort();
  const transport = createTransport({
    host: '127.0.0.1',
    protocol: 'http:',
    port: dead,
    ipCandidates: [],
    timeoutMs: 800,
  });
  await assert.rejects(
    () => requestDeviceCode(transport, { clientId: 'cid' }),
    (error) => {
      assert.equal(error.name, 'OAuthError');
      assert.equal(error.code, 'ECONNREFUSED');
      assert.equal(error.attempts.length, 1);
      return true;
    },
  );
});

test('pollForToken：第一次轮询就拿到令牌', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const logs = logCollector();

  const result = await pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
    log: logs.log,
  });

  assert.equal(result.ok, true);
  assert.equal(result.token, DEVICE_TOKEN);
  assert.equal(result.scope, 'repo');
  const sent = fake.tokenRequests()[0].form;
  assert.equal(sent.client_id, 'cid');
  assert.equal(sent.device_code, 'dev-code-0001');
  assert.equal(sent.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  // 令牌明文不得出现在日志里
  assert.ok(logs.lines.length > 0);
  assert.ok(logs.lines.every((line) => !line.includes(DEVICE_TOKEN)));
});

test('pollForToken：authorization_pending 之后成功', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [
      { error: 'authorization_pending' },
      { error: 'authorization_pending' },
      { access_token: DEVICE_TOKEN, token_type: 'bearer', scope: 'repo' },
    ],
  });
  t.after(() => fake.close());
  const ticks = [];

  const result = await pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
    onTick: (tick) => ticks.push(tick),
  });

  assert.equal(result.ok, true);
  assert.equal(result.token, DEVICE_TOKEN);
  assert.equal(fake.tokenRequests().length, 3);
  assert.equal(ticks.length, 3);
  assert.equal(ticks[0].error, null);
  assert.ok(ticks[0].remainingMs <= 5000);
  assert.ok(ticks[2].elapsedMs >= ticks[0].elapsedMs);
});

test('pollForToken：slow_down 会拉长轮询间隔', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [
      { error: 'slow_down', interval: 0.12 },
      { access_token: DEVICE_TOKEN, token_type: 'bearer', scope: 'repo' },
    ],
  });
  t.after(() => fake.close());
  const intervals = [];

  const result = await pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
    onTick: (tick) => intervals.push(tick.intervalSeconds),
  });

  assert.equal(result.ok, true);
  const polls = fake.tokenRequests();
  assert.equal(polls.length, 2);
  const gap = polls[1].at - polls[0].at;
  assert.ok(gap >= 100, `slow_down 后第二次轮询应至少等 120ms，实际 ${gap}ms`);
  assert.equal(intervals[0], 0.01);
  assert.equal(intervals[1], 0.12);
});

test('pollForToken：expired_token → reason=expired', async (t) => {
  const fake = await startFakeGitHub({ tokenResponses: [{ error: 'expired_token' }] });
  t.after(() => fake.close());

  const result = await pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
  });

  assert.deepEqual(result, { ok: false, reason: 'expired', detail: '设备码已过期，请重新开始授权' });
});

test('pollForToken：access_denied → reason=denied；incorrect_client_credentials → reason=error', async (t) => {
  const denied = await startFakeGitHub({ tokenResponses: [{ error: 'access_denied' }] });
  t.after(() => denied.close());
  const deniedResult = await pollForToken(fakeTransport(denied), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
  });
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.reason, 'denied');

  const badClient = await startFakeGitHub({
    tokenResponses: [
      { error: 'incorrect_client_credentials', error_description: 'The client_id is not valid' },
    ],
  });
  t.after(() => badClient.close());
  const badResult = await pollForToken(fakeTransport(badClient), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
  });
  assert.equal(badResult.ok, false);
  assert.equal(badResult.reason, 'error');
  assert.match(badResult.detail, /client_id is not valid/);
});

test('pollForToken：AbortSignal 取消 → reason=aborted，且不写日志', async (t) => {
  const fake = await startFakeGitHub({ tokenResponses: [{ error: 'authorization_pending' }] });
  t.after(() => fake.close());
  const logs = logCollector();
  const controller = new AbortController();

  const pending = pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.05,
    expiresInSeconds: 30,
    signal: controller.signal,
    log: logs.log,
  });
  setTimeout(() => controller.abort(), 30);
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'aborted');
  assert.deepEqual(logs.lines, [], 'aborted 不应产生任何日志');
});

test('pollForToken：连续网络失败 → reason=error，并通过 onTick 汇报 error', async () => {
  const dead = await getClosedPort();
  const transport = createTransport({
    host: '127.0.0.1',
    protocol: 'http:',
    port: dead,
    ipCandidates: [],
    timeoutMs: 500,
  });
  const errors = [];

  const result = await pollForToken(transport, {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.01,
    expiresInSeconds: 5,
    onTick: (tick) => errors.push(tick.error),
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'error');
  assert.match(result.detail, /ECONNREFUSED/);
  assert.equal(errors.length, 3);
  assert.ok(errors.every((entry) => typeof entry === 'string' && entry.includes('ECONNREFUSED')));
});

test('pollForToken：等待超时（设备码过期时间已用尽）→ reason=timeout', async (t) => {
  const fake = await startFakeGitHub({ tokenResponses: [{ error: 'authorization_pending' }] });
  t.after(() => fake.close());

  const result = await pollForToken(fakeTransport(fake), {
    clientId: 'cid',
    deviceCode: 'dev-code-0001',
    intervalSeconds: 0.05,
    expiresInSeconds: 0.15,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
});

// ---------------------------------------------------------------- 令牌校验

test('verifyToken：成功时给出 login 与 x-oauth-scopes 权限', async (t) => {
  const fake = await startFakeGitHub({ userScopes: 'repo, read:org', validToken: DEVICE_TOKEN });
  t.after(() => fake.close());

  const result = await verifyToken(fakeTransport(fake), DEVICE_TOKEN);
  assert.equal(result.ok, true);
  assert.equal(result.login, 'octocat');
  assert.deepEqual(result.scopes, ['repo', 'read:org']);
  assert.equal(result.scopeString, 'repo read:org');

  const sent = fake.requests.at(-1);
  assert.equal(sent.url, '/user');
  assert.equal(sent.headers.authorization, `Bearer ${DEVICE_TOKEN}`);
  assert.equal(sent.headers.host, `127.0.0.1:${fake.port}`, 'verifyToken 不应自行切换 host');
});

test('verifyToken：401 时返回 ok=false，且 detail 里没有令牌明文', async (t) => {
  const fake = await startFakeGitHub({ validToken: DEVICE_TOKEN });
  t.after(() => fake.close());

  const result = await verifyToken(fakeTransport(fake), 'not-a-real-token');
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'HTTP 401');
  assert.ok(!result.detail.includes('not-a-real-token'));

  const empty = await verifyToken(fakeTransport(fake), '');
  assert.equal(empty.ok, false);
  assert.ok(empty.detail.length > 0);
});

test('verifyToken：显式 apiHost/apiPort 覆盖时打到覆盖目标，不再带备用 IP 回退', async (t) => {
  const bound = await startFakeGitHub(); // transport 绑定的主机（不该被 /user 用到）
  t.after(() => bound.close());
  const api = await startFakeGitHub({ validToken: DEVICE_TOKEN, userScopes: 'gist' });
  t.after(() => api.close());

  const transport = fakeTransport(bound);
  const result = await verifyToken(transport, DEVICE_TOKEN, { apiHost: '127.0.0.1', apiPort: api.port });

  assert.equal(result.ok, true);
  assert.deepEqual(result.scopes, ['gist']);
  assert.equal(bound.requests.filter((r) => r.url === '/user').length, 0);
  const seen = api.requests.filter((r) => r.url === '/user');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.host, `127.0.0.1:${api.port}`);
  // 覆盖主机时只走一个入口（备用 IP 是原主机的地址，套到别的主机上会打错地址）
  assert.equal(transport.describe().attempts.length, 1);
});

// ---------------------------------------------------------------- 本地回调流程

/** 起一个流程并等它进入「等待浏览器」状态。 */
function launchCallbackFlow(fake, options = {}) {
  let resolveWaiting;
  const waiting = new Promise((resolve) => {
    resolveWaiting = resolve;
  });
  const flow = startCallbackFlow({
    clientId: 'cid-callback',
    scope: 'repo',
    authorizationEndpoint: `${fake.url}/login/oauth/authorize`,
    tokenEndpoint: `${fake.url}/login/oauth/access_token`,
    preferredPort: 0,
    timeoutMs: 5000,
    onWaiting: (info) => resolveWaiting(info),
    ...options,
  });
  return { flow, waiting };
}

/** 端口是否已经释放。 */
async function isPortFree(port) {
  const probe = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', resolve);
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => probe.close(() => resolve()));
  }
}

test('startCallbackFlow（client secret）：走注入的 transport 换令牌，并在结束后关闭本地服务', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [{ access_token: CALLBACK_TOKEN, token_type: 'bearer', scope: 'repo' }],
  });
  t.after(() => fake.close());
  const logs = logCollector();
  // 注意：host 故意写成指向不了 github.com 的假主机，只有 transport 才认识这个端点
  const transport = fakeTransport(fake);

  const { flow, waiting } = launchCallbackFlow(fake, { clientSecret: 'shhh-secret', transport, log: logs.log });
  const info = await waiting;

  assert.equal(info.port > 0, true);
  assert.equal(info.redirectUri, `http://127.0.0.1:${info.port}/callback`);
  assert.equal(info.usePkce, false);
  assert.match(info.authorizeUrl, /^http:\/\/127\.0\.0\.1:\d+\/login\/oauth\/authorize\?/);
  assert.match(info.authorizeUrl, /client_id=cid-callback/);
  assert.match(info.authorizeUrl, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fcallback/);
  assert.match(info.authorizeUrl, /state=[0-9a-f]{32}/);

  const browser = await fetch(info.authorizeUrl, { redirect: 'follow' });
  assert.equal(browser.status, 200);
  assert.match(await browser.text(), /授权完成/);

  const result = await flow;
  assert.equal(result.ok, true);
  assert.equal(result.token, CALLBACK_TOKEN);

  const exchanged = fake.tokenRequests().at(-1).form;
  assert.equal(exchanged.client_id, 'cid-callback');
  assert.equal(exchanged.code, 'fake-callback-code');
  assert.equal(exchanged.grant_type, 'authorization_code');
  assert.equal(exchanged.client_secret, 'shhh-secret');
  assert.equal(exchanged.code_verifier, undefined);
  assert.equal(exchanged.redirect_uri, info.redirectUri);

  assert.ok(logs.lines.some((line) => line.includes('已取得令牌')));
  assert.ok(logs.lines.every((line) => !line.includes(CALLBACK_TOKEN)));
  assert.equal(await isPortFree(info.port), true, '流程结束后必须释放回调端口');
});

test('startCallbackFlow（PKCE，无 clientSecret）：带 code_challenge 并回传 code_verifier', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [{ access_token: CALLBACK_TOKEN, token_type: 'bearer', scope: 'repo' }],
  });
  t.after(() => fake.close());

  const { flow, waiting } = launchCallbackFlow(fake, { transport: fakeTransport(fake) });
  const info = await waiting;
  assert.equal(info.usePkce, true);
  assert.match(info.authorizeUrl, /code_challenge_method=S256/);
  const challenge = new URL(info.authorizeUrl).searchParams.get('code_challenge');
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);

  await fetch(info.authorizeUrl, { redirect: 'follow' });
  const result = await flow;
  assert.equal(result.ok, true);

  const exchanged = fake.tokenRequests().at(-1).form;
  assert.equal(exchanged.client_secret, undefined);
  assert.match(exchanged.code_verifier, /^[A-Za-z0-9_-]{43}$/);
  const { createHash } = await import('node:crypto');
  const recomputed = createHash('sha256').update(exchanged.code_verifier).digest('base64url');
  assert.equal(recomputed, challenge, 'code_verifier 必须能对上 code_challenge');
});

test('startCallbackFlow：state 不匹配 → reason=state_mismatch，且不换令牌、关闭服务', async (t) => {
  const fake = await startFakeGitHub({ authorizeState: 'tampered-state' });
  t.after(() => fake.close());

  const { flow, waiting } = launchCallbackFlow(fake, { clientSecret: 'shhh-secret', transport: fakeTransport(fake) });
  const info = await waiting;

  const browser = await fetch(info.authorizeUrl, { redirect: 'follow' });
  assert.equal(browser.status, 400);

  const result = await flow;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'state_mismatch');
  assert.equal(fake.tokenRequests().length, 0, 'state 不匹配时不能换令牌');
  assert.equal(await isPortFree(info.port), true);
});

test('startCallbackFlow：回调带 error=access_denied → reason=denied', async (t) => {
  const fake = await startFakeGitHub({ authorizeCode: '' });
  t.after(() => fake.close());
  // 让假授权页直接回调 error 参数
  const { flow, waiting } = launchCallbackFlow(fake, {
    clientSecret: 'shhh-secret',
    transport: fakeTransport(fake),
    openUrl: async (url) => {
      const info = new URL(url);
      const redirect = new URL(info.searchParams.get('redirect_uri'));
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('state', info.searchParams.get('state'));
      await fetch(redirect, { redirect: 'follow' });
    },
  });
  const info = await waiting;
  const result = await flow;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'denied');
  assert.equal(info.port > 0, true);
  assert.equal(await isPortFree(info.port), true);
});

test('startCallbackFlow：超时 → reason=timeout，服务照样关闭', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());

  const { flow, waiting } = launchCallbackFlow(fake, { clientSecret: 'shhh-secret', timeoutMs: 120 });
  const info = await waiting;
  const result = await flow;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(await isPortFree(info.port), true);
});

test('startCallbackFlow：AbortSignal 取消 → reason=aborted，服务照样关闭', async (t) => {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());
  const controller = new AbortController();

  const { flow, waiting } = launchCallbackFlow(fake, {
    clientSecret: 'shhh-secret',
    signal: controller.signal,
  });
  const info = await waiting;
  controller.abort();
  const result = await flow;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'aborted');
  assert.equal(await isPortFree(info.port), true);
});

test('startCallbackFlow：首选端口被占用时自动换临时端口', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [{ access_token: CALLBACK_TOKEN, token_type: 'bearer' }],
  });
  t.after(() => fake.close());

  const squatter = http.createServer((_req, res) => res.end('busy'));
  await new Promise((resolve) => squatter.listen(0, '127.0.0.1', resolve));
  const busyPort = squatter.address().port;
  t.after(() => new Promise((resolve) => {
    squatter.close(() => resolve());
    squatter.closeAllConnections?.();
  }));

  const { flow, waiting } = launchCallbackFlow(fake, {
    clientSecret: 'shhh-secret',
    transport: fakeTransport(fake),
    preferredPort: busyPort,
  });
  const info = await waiting;
  assert.notEqual(info.port, busyPort);

  await fetch(info.authorizeUrl, { redirect: 'follow' });
  const result = await flow;
  assert.equal(result.ok, true);
  assert.equal(result.token, CALLBACK_TOKEN);
  assert.equal(await isPortFree(info.port), true);
});

test('startCallbackFlow：换令牌失败时不泄露 client_secret / code', async (t) => {
  const fake = await startFakeGitHub({
    tokenResponses: [{ error: 'bad_verification_code', error_description: 'The code passed is incorrect' }],
  });
  t.after(() => fake.close());

  const { flow, waiting } = launchCallbackFlow(fake, {
    clientSecret: 'super-secret-value',
    transport: fakeTransport(fake),
  });
  const info = await waiting;
  await fetch(info.authorizeUrl, { redirect: 'follow' });
  const result = await flow;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'error');
  assert.match(result.detail, /code passed is incorrect/);
  assert.ok(!result.detail.includes('super-secret-value'));
});
