/**
 * host 半边的装载测试：用假的 cordis 上下文调用真正的 `apply()`。
 *
 * 这条测试的价值在于「不启动客户端也能发现 API 误用」——例如 `ctx.set()`
 * （只能覆盖已 provide 的服务，注册服务必须用 `ctx.provide()`）这种错，
 * 在真机上表现为插件整个加载失败，而这里能立刻抓到。
 *
 * 运行：node --test --test-isolation=none test/apply.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// `apply()` 会建真实连接日志（默认落在 <DSH_HOME>/logs 下）。测试必须把它重定向到
// 临时目录：否则每跑一次测试就往用户的真实日志里塞一对 log.start / warmup，
// 用户排查时会被这些噪音误导（本机真的踩过：日志里 30 多条 test 产生的 log.start）。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-gh-apply-home-'));

const NAME = 'dsh-github-connect';

function fakeCredentials(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    resolve: async (ref) => (values.has(ref) ? { value: values.get(ref) } : undefined),
    set: async (ref, value) => values.set(ref, value),
    unset: async (ref) => values.delete(ref),
  };
}

function fakeContext({ withWebServer = true, withCommands = true, withClientModules = false } = {}) {
  const state = {
    provided: new Map(),
    routes: [],
    commands: [],
    effects: [],
    disposeHandlers: [],
    services: [],
  };

  const context = {
    credentials: fakeCredentials(),
    logger: { info() {}, warn() {} },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1769',
      register(route) {
        state.routes.push(route);
        return () => {
          state.routes = state.routes.filter((entry) => entry !== route);
        };
      },
    },
    commands: {
      register(options) {
        state.commands.push(options);
        return { dispose() {} };
      },
    },
    clientModules: withClientModules
      ? { clientPath: (id) => (id === NAME ? 'X:/local-plugins/dsh-github-connect/lib/client.js' : undefined) }
      : undefined,
    provide(name, value) {
      state.provided.set(name, value);
      return () => state.provided.delete(name);
    },
    set() {
      throw new Error('ctx.set 不该被使用（注册服务要用 ctx.provide）');
    },
    inject(names, callback) {
      state.services.push(...names);
      const missing = names.filter(
        (name) =>
          (name === 'webServer' && !withWebServer) ||
          (name === 'commands' && !withCommands) ||
          (name === 'clientModules' && !withClientModules),
      );
      if (missing.length > 0) return undefined;
      return callback(context);
    },
    effect(execute, label) {
      const dispose = execute();
      state.effects.push({ label, dispose });
      return dispose;
    },
    on(event, handler) {
      state.disposeHandlers.push({ event, handler });
    },
  };

  return { context, state };
}

test('apply 会挂上服务、端点与斜杠命令', async () => {
  const plugin = await import('../lib/index.js');
  assert.equal(plugin.name, NAME);
  assert.deepEqual(plugin.inject, ['credentials']);

  const { context, state } = fakeContext();
  plugin.apply(context, { refName: 'GITHUB_TOKEN', flow: 'device' });
  await new Promise((resolve) => setTimeout(resolve, 10));

  // 服务
  const service = state.provided.get('githubConnect');
  assert.ok(service !== undefined, '必须 provide githubConnect 服务');
  assert.deepEqual(
    Object.keys(service).sort(),
    ['arm', 'cancel', 'claim', 'configSummary', 'disconnect', 'logPath', 'peek', 'probeNetwork', 'refresh', 'start', 'status'].sort(),
  );
  const status = await service.status();
  assert.equal(status.connected, false);
  assert.equal(service.configSummary().refName, 'GITHUB_TOKEN');
  assert.equal(service.configSummary().effectiveFlow, 'device');
  // 日志必须落在测试自己的临时 DSH_HOME 里，绝不能写到用户的真实日志目录。
  assert.ok(
    service.logPath().directory.includes('dsh-gh-apply-home-'),
    `apply() 的日志目录必须被重定向到临时目录：${service.logPath().directory}`,
  );

  // HTTP 端点
  assert.deepEqual(
    state.routes.map((route) => route.path).sort(),
    [
      '/dsh-github-connect/arm',
      '/dsh-github-connect/cancel',
      '/dsh-github-connect/claim',
      '/dsh-github-connect/disconnect',
      '/dsh-github-connect/event',
      '/dsh-github-connect/log',
      '/dsh-github-connect/open',
      '/dsh-github-connect/peek',
      '/dsh-github-connect/refresh',
      '/dsh-github-connect/selfcheck',
      '/dsh-github-connect/start',
      '/dsh-github-connect/status',
    ].sort(),
  );

  // 斜杠命令
  assert.deepEqual(
    state.commands.map((command) => command.name).sort(),
    ['github-connect', 'github-disconnect', 'github-status'],
  );
  assert.ok(state.commands.every((command) => typeof command.handler === 'function'));

  // 生命周期：卸载走 ctx.effect 的清理函数。
  // 0.2.2 的 cordis（@deepseek-ai/cordis 4.1）**没有 `dispose` 事件**
  // （src/{events,fiber}.ts 全文 0 命中），所以这里断言 teardown effect，
  // 而不是旧的 ctx.on('dispose', …)。
  const teardown = state.effects.find((entry) => entry.label === 'dsh-github-connect: teardown');
  assert.ok(teardown !== undefined, '必须挂上 teardown effect');
  assert.equal(typeof teardown.dispose, 'function');
  await teardown.dispose();
  assert.deepEqual(state.disposeHandlers, []);
});

test('行配置缺项时依然能装载（默认值来自 normalizeConfig）', async () => {
  const plugin = await import('../lib/index.js');
  const { context, state } = fakeContext();
  plugin.apply(context, undefined);
  const service = state.provided.get('githubConnect');
  assert.equal(service.configSummary().refName, 'GITHUB_TOKEN');
  assert.equal(service.configSummary().githubHost, 'github.com');
});

test('缺少 webServer / commands 服务时照样装载（非 web 客户端）', async () => {
  const plugin = await import('../lib/index.js');
  const { context, state } = fakeContext({ withWebServer: false, withCommands: false });
  plugin.apply(context, {});
  assert.ok(state.provided.has('githubConnect'), '服务仍然提供');
  assert.deepEqual(state.routes, []);
  assert.deepEqual(state.commands, []);
});

test('斜杠命令 /github-status 在未连接时给出可读文案', async () => {
  const plugin = await import('../lib/index.js');
  const { context, state } = fakeContext();
  plugin.apply(context, {});
  const command = state.commands.find((entry) => entry.name === 'github-status');
  const result = await command.handler({ rawInput: '', agent: { inject() {} } });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /GitHub/);
  assert.match(result.text, /未连接/);
});

/** 直接驱动一条已注册路由（假 req/res，够用即可）。 */
async function callRoute(routes, path) {
  const route = routes.find((entry) => entry.path === path);
  assert.ok(route !== undefined, `路由 ${path} 没注册`);
  const captured = {};
  await route.handler(
    { method: 'GET', headers: { 'x-dsh-github-connect': '1', origin: 'http://127.0.0.1:1769' } },
    {
      writeHead(status) {
        captured.status = status;
      },
      end(body) {
        captured.body = body;
      },
    },
  );
  return { status: captured.status, payload: JSON.parse(captured.body) };
}

test('自检端点经由真实 apply() 报告装载事实（含客户端模块是否入图）', async () => {
  const plugin = await import('../lib/index.js');
  const { context, state } = fakeContext({ withClientModules: true });
  plugin.apply(context, {});

  const { status, payload } = await callRoute(state.routes, '/dsh-github-connect/selfcheck');
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.self.plugin.name, NAME);
  assert.ok(payload.self.plugin.features.includes('selfcheck'));
  assert.equal(payload.self.host.rowActive, true);
  assert.equal(payload.self.host.endpoints, true);
  assert.equal(payload.self.host.commands, true);
  assert.equal(payload.self.host.clientModules, true);
  // 路径是假的、读不到，但「注册过」这件事由 clientPath 返回字符串本身就证明了。
  assert.equal(payload.self.client.registered, true);
  assert.match(payload.self.client.modulePath, /client\.js$/);
});

test('没有 clientModules 服务时自检如实报 false，而不是假装知道', async () => {
  const plugin = await import('../lib/index.js');
  const { context, state } = fakeContext();
  plugin.apply(context, {});

  const { payload } = await callRoute(state.routes, '/dsh-github-connect/selfcheck');
  assert.equal(payload.self.host.clientModules, false);
  assert.equal(payload.self.client.registered, false);
  assert.equal(payload.self.client.modulePath, undefined);
});
