/**
 * 浏览器半边的离线渲染测试。
 *
 * 为什么值得写：卡片渲染只能在真实客户端里看，而宿主侧的验证（行、服务、端点）都
 * 到不了这里。所以用「极简 React 影子 + 假 DOM/定时器/fetch」把 lib/client.js 当
 * 真模块加载进来，把每种状态都挂载一遍，并点一遍按钮、放一遍定时器。
 *
 * 影子刻意做得很小，但保持了 React 的语义：createElement 子节点归一化（1 个 → 该值，
 * 多个 → 数组，空 → undefined）、hooks 按调用顺序的槽位存储、deps 用 Object.is 比较、
 * effect 在渲染后执行并可返回 cleanup。
 *
 * 运行：node --test --test-isolation=none test/client.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createConnection } from '../lib/connection.js';
import { routeTable } from '../lib/routes.js';

const SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

// ---------------------------------------------------------------- 极简 React 影子

/** 归一化子节点，跟 React 的 props.children 规则一致。 */
function normalizeChildren(children) {
  const flat = children.flat(Infinity).filter((child) => child !== undefined && child !== null && child !== false && child !== true);
  if (flat.length === 0) return undefined;
  return flat.length === 1 ? flat[0] : flat;
}

function createElement(type, props, ...children) {
  return { $$el: true, type, props: { ...(props ?? {}), children: normalizeChildren(children) } };
}

const sameDeps = (a, b) => a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

/**
 * hooks 运行时：像 React 的 fiber 那样，把「当前正在渲染的实例」放在一个指针上，
 * 于是多个实例（详情页会同时挂 summary 与 page 两份）可以共用同一组 hook 函数。
 */
function createHookRuntime() {
  let current;
  let tree;

  const useState = (initial) => {
    const index = current.cursor++;
    const store = current; // setter 可能在渲染之外被调用，所以在这里把实例捕获住
    const slot = (store.slots[index] ??= {});
    if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial;
    return [
      slot.value,
      (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
        store.dirty = true;
      },
    ];
  };

  const useRef = (initial) => {
    const index = current.cursor++;
    const slot = (current.slots[index] ??= {});
    slot.ref ??= { current: initial };
    return slot.ref;
  };

  const useCallback = (fn, deps) => {
    const index = current.cursor++;
    const slot = (current.slots[index] ??= {});
    if (slot.deps === undefined || !sameDeps(slot.deps, deps)) {
      slot.deps = deps;
      slot.fn = fn;
    }
    return slot.fn;
  };

  const useEffect = (fn, deps) => {
    const index = current.cursor++;
    const slot = (current.slots[index] ??= {});
    if (slot.deps !== undefined && deps !== undefined && sameDeps(slot.deps, deps)) return;
    slot.deps = deps;
    current.pendingEffects.push({ slot, fn });
  };

  return {
    React: { createElement, useState, useRef, useCallback, useEffect },
    /** 进入一个实例的渲染：重置游标与本次的 effect 队列。 */
    enter(store, component, props) {
      current = store;
      store.cursor = 0;
      store.pendingEffects = [];
      tree = component(props);
      return tree;
    },
    /** 离开渲染：执行本次排队的 effect（effect 返回的 cleanup 留着下次替换或卸载时调）。 */
    leave() {
      const { pendingEffects } = current;
      current = undefined;
      for (const effect of pendingEffects) {
        if (typeof effect.slot.cleanup === 'function') effect.slot.cleanup();
        effect.slot.cleanup = effect.fn();
      }
      return tree;
    },
  };
}

/** 一个挂载点：持有一个实例的 hooks 槽位与重渲染循环。 */
function createMounter(runtime, component) {
  const store = { slots: [], cursor: 0, dirty: false, pendingEffects: [], tree: undefined };

  const mounter = {
    store,
    props: undefined,
    render(props) {
      mounter.props = props;
      let guard = 0;
      do {
        store.dirty = false;
        const tree = runtime.enter(store, component, props);
        runtime.leave();
        store.tree = tree;
      } while (store.dirty && (guard += 1) < 10);
      return store.tree;
    },
    get tree() {
      return store.tree;
    },
    unmount() {
      for (const slot of store.slots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup();
        if (slot !== undefined) slot.cleanup = undefined;
      }
    },
  };

  return mounter;
}

/** 遍历元素树。 */
function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (node === undefined || node === null || typeof node === 'string' || typeof node === 'number') return;
  if (node.$$el !== true) return;
  visit(node);
  walk(node.props.children, visit);
}

/** 把树里的可见文本拼起来（Button 的文案也算）。 */
function textOf(node) {
  const parts = [];
  walk(node, (element) => {
    if (typeof element.props.children === 'string') parts.push(element.props.children);
  });
  return parts.join(' ');
}

/** 按文案找按钮（primitives.Button 的桩）。 */
function findButton(node, label, ButtonStub) {
  let found;
  walk(node, (element) => {
    if (element.type === ButtonStub && element.props.children === label) found = element;
  });
  return found;
}

function labelsOf(node, ButtonStub) {
  const labels = [];
  walk(node, (element) => {
    if (element.type === ButtonStub && typeof element.props.children === 'string') labels.push(element.props.children);
  });
  return labels;
}

// ------------------------------------------------------------------- 客户端宿主环境

/** 每次测试独立的环境：模块加载、假 ctx、假 fetch/定时器/clipboard。 */
function createEnvironment({ responses = {} } = {}) {
  const dictionaries = {};
  const calls = [];
  const opened = [];
  const clipboard = [];
  const timers = new Map();
  const effects = [];
  let nextTimer = 1;
  let registered;

  /** 本环境里所有挂载点：setState 之后由 settle() 统一补渲染（近似 React 的自动重渲染）。 */
  const mounters = [];

  const environment = {
    calls,
    opened,
    clipboard,
    responses,
    dictionaries,
    mounters,
    /**
     * 让所有微任务跑完；并且只要有实例被 setState 标脏，就补一次渲染
     * （effect 只在渲染时执行，所以不需要在测试里手动记得重渲染）。
     */
    async settle() {
      for (let round = 0; round < 20; round += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        for (const mounter of mounters) {
          if (mounter.store.dirty) mounter.render(mounter.props);
        }
      }
    },
    /** 放定时器：kind = 'interval' | 'timeout'，ms 可选过滤。 */
    async fire(kind, ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.kind !== kind) continue;
        if (ms !== undefined && timer.ms !== ms) continue;
        timer.fn();
        if (timer.kind === 'timeout') timers.delete(id);
      }
      await environment.settle();
    },
    get timerCount() {
      return timers.size;
    },
    /** 还没清理的循环定时器数量（轮询 1.5s / 倒计时 1s），用来断言「该停就停」。 */
    get intervalCount() {
      let count = 0;
      for (const timer of timers.values()) if (timer.kind === 'interval') count += 1;
      return count;
    },
    get registered() {
      return registered;
    },
    get slotOptions() {
      return registered?.options;
    },
    /** 用假上下文 apply 一次，返回卡片组件。 */
    load() {
      const fetchStub = async (url, options = {}) => {
        const path = String(url).replace(/^.*\/dsh-github-connect/, '') || String(url);
        calls.push({ url: String(url), path, method: options.method ?? 'GET', headers: options.headers });
        const handler = responses[path === '' ? '/' : path];
        if (handler === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'HTTP 404' }) };
        const result = await (typeof handler === 'function' ? handler(options) : handler);
        if (result instanceof Error) throw result;
        return { ok: result.status === undefined ? true : result.status < 300, status: result.status ?? 200, json: async () => result.payload };
      };

      const sandbox = {
        window: {
          __ModuleLoader__: {
            load(spec) {
              environment.spec = spec;
            },
          },
          open(url, target, features) {
            opened.push({ url, target, features });
            return { closed: false };
          },
        },
        fetch: fetchStub,
        navigator: { clipboard: { writeText: async (text) => void clipboard.push(text) } },
        document: {},
        setInterval(fn, ms) {
          const id = nextTimer++;
          timers.set(id, { fn, ms, kind: 'interval' });
          return id;
        },
        clearInterval(id) {
          timers.delete(id);
        },
        setTimeout(fn, ms) {
          const id = nextTimer++;
          timers.set(id, { fn, ms, kind: 'timeout' });
          return id;
        },
        clearTimeout(id) {
          timers.delete(id);
        },
      };

      // 经典脚本：直接在当前 realm 里执行，把 window 等当作参数注入。
      // eslint-disable-next-line no-new-func
      new Function(...Object.keys(sandbox), SOURCE)(...Object.values(sandbox));
      assert.ok(environment.spec !== undefined, '脚本必须调用 window.__ModuleLoader__.load');
      assert.equal(environment.spec.id, 'dsh-github-connect');

      const requireStub = (name) => {
        if (name === 'react') return environment.react;
        if (name === '@deepseek-ai/dsh-client-ui-primitives') return environment.primitives;
        throw new Error(`require("${name}") 不在种子表里`);
      };

      let card;
      let slotComponent;
      const ctx = {
        effect(execute) {
          const dispose = execute();
          effects.push(dispose);
          return dispose;
        },
        locale: {
          bind: (ns) => (key) => dictionaries[ns]?.zh?.[key] ?? key,
          register: (ns, dict) => {
            dictionaries[ns] = dict;
          },
        },
        slots: {
          inject: (name, callback) => {
            environment.injectedInto = name;
            return callback();
          },
          register(options, component) {
            registered = { options, component };
            slotComponent = component;
            return () => {
              registered = undefined;
            };
          },
        },
      };

      const plugin = environment.spec.factory(requireStub);
      plugin.apply(ctx);
      assert.equal(environment.injectedInto, 'plugins.item');
      card = slotComponent;
      environment.component = card;
      environment.plugin = plugin;
      environment.ctx = ctx;
      return card;
    },
  };

  environment.primitives = {
    Button: function Button(props) {
      return createElement('button', { disabled: props.disabled, onClick: props.onClick, 'data-variant': props.variant }, props.children);
    },
  };

  // 影子 React 的 hooks 必须先就位再 load：factory 在调用时就把 hooks 解构走了。
  const runtime = createHookRuntime();
  environment.runtime = runtime;
  environment.react = runtime.React;

  return environment;
}

/** 再挂一个同模块的实例（用来复现「详情页同时挂 summary 与 page」）。 */
function mountAnother(environment, props) {
  const mounter = createMounter(environment.runtime, environment.component);
  environment.mounters.push(mounter);
  return { mounter, tree: mounter.render(props) };
}

/** 挂载已经注册好的卡片组件。 */
function mountCard(environment, props) {
  return mountAnother(environment, props);
}

// ------------------------------------------------------------------------ 测试数据

const PENDING_DEVICE = {
  status: {
    connected: false,
    pending: {
      flow: 'device',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      authorizeUrl: 'https://github.com/login/device?user_code=ABCD-1234',
      expiresAt: Date.now() + 600_000,
    },
  },
  config: { refName: 'GITHUB_TOKEN', scopes: 'repo read:org', effectiveFlow: 'device' },
};

const CONNECTED = {
  status: { connected: true, login: 'octocat', scopes: 'read:org, repo' },
  config: { refName: 'GITHUB_TOKEN', scopes: 'repo read:org', effectiveFlow: 'device' },
};

const DISCONNECTED = {
  status: { connected: false },
  config: { refName: 'GITHUB_TOKEN', scopes: 'repo read:org', effectiveFlow: 'device' },
};

const ok = (payload) => () => ({ status: 200, payload }) ;

// --------------------------------------------------------------------------- 测试

test('装载契约：只 require 种子表里的名字，并注册 plugins.item 槽位', () => {
  const environment = createEnvironment();
  environment.load();

  assert.deepEqual(environment.plugin.inject, ['slots', 'locale']);
  assert.equal(environment.slotOptions.name, 'plugins.item');
  assert.equal(environment.slotOptions.id, 'dsh-github-connect');
  assert.equal(typeof environment.slotOptions.order, 'number');
  assert.equal(environment.slotOptions.locale, 'dsh-github-connect');
  assert.equal(environment.slotOptions.label(), 'GitHub 连接');
  assert.equal(environment.dictionaries['dsh-github-connect'].zh.title, 'GitHub 连接');
  assert.equal(environment.dictionaries['dsh-github-connect'].en.title, 'GitHub connection');
});

test('summary 视图：未连接 / 等待授权 / 已连接都只报状态', async () => {
  for (const [payload, expected] of [
    [DISCONNECTED, '未连接'],
    [PENDING_DEVICE, '等待授权 · ABCD-1234'],
    [CONNECTED, '已连接 · octocat'],
  ]) {
    const environment = createEnvironment({ responses: { '/status': ok(payload), '/peek': ok(payload) } });
    environment.load();
    const { mounter } = mountCard(environment, { view: 'summary' });
    await environment.settle();
    const text = textOf(mounter.render({ view: 'summary' }));
    assert.ok(text.includes(expected), `期望「${expected}」，实际「${text}」`);
  }
});

test('summary 视图：本地回调流程（没有用户码）时用流程名兜底', async () => {
  const payload = {
    status: { connected: false, pending: { flow: 'callback', userCode: '', authorizeUrl: 'https://github.com/login/oauth/authorize?x=1' } },
    config: { effectiveFlow: 'callback', refName: 'GITHUB_TOKEN', scopes: 'repo' },
  };
  const environment = createEnvironment({ responses: { '/status': ok(payload), '/peek': ok(payload) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'summary' });
  await environment.settle();
  assert.match(textOf(mounter.render({ view: 'summary' })), /等待授权 · 本地回调/);
});

test('page 视图（未连接）：按钮会发出 POST /start 并带上自定义头', async () => {
  const environment = createEnvironment({
    responses: {
      '/status': ok(DISCONNECTED),
      '/peek': ok(DISCONNECTED),
      '/start': ok({ ok: true, flow: 'device', ...PENDING_DEVICE }),
    },
  });
  environment.load();
  const { mounter, tree } = mountCard(environment, { view: 'page' });
  assert.match(textOf(tree), /还没有令牌/);

  const button = findButton(tree, '连接 GitHub', environment.primitives.Button);
  assert.ok(button !== undefined, '未连接时必须给出「连接 GitHub」按钮');
  assert.equal(button.props.variant, 'primary');

  button.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });

  const startCall = environment.calls.find((call) => call.path === '/start');
  assert.ok(startCall !== undefined, '点击后要调用 /start');
  assert.equal(startCall.method, 'POST');
  assert.equal(startCall.headers['x-dsh-github-connect'], '1');
});

test('page 视图（等待授权）：大字用户码 + 倒计时 + 取消', async () => {
  const environment = createEnvironment({
    responses: {
      '/status': ok(PENDING_DEVICE),
      '/peek': ok(PENDING_DEVICE),
      '/cancel': ok({ ok: true, cancelled: true, ...DISCONNECTED }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const tree = mounter.render({ view: 'page' });

  const text = textOf(tree);
  assert.match(text, /用户码/);
  assert.match(text, /ABCD-1234/);
  assert.match(text, /剩余 \d+:\d\d/, '要有倒计时');

  // 大字样式还在（用户码要显眼）
  let codeStyle;
  walk(tree, (element) => {
    if (element.props.children === 'ABCD-1234') codeStyle = element.props.style;
  });
  assert.equal(codeStyle.fontSize, '22px');
  assert.equal(codeStyle.userSelect, 'all');

  const cancel = findButton(tree, '取消', environment.primitives.Button);
  cancel.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.ok(environment.calls.some((call) => call.path === '/cancel' && call.method === 'POST'));
});

test('关键需求：拿到设备码就自动打开授权页并自动复制用户码，且只做一次', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(PENDING_DEVICE), '/peek': ok(PENDING_DEVICE) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });

  assert.equal(environment.opened.length, 1, '应自动打开一次授权页');
  assert.equal(environment.opened[0].url, 'https://github.com/login/device?user_code=ABCD-1234');
  assert.ok(environment.clipboard.includes('ABCD-1234'), '用户码应进剪贴板');

  // 再渲染几轮（模拟轮询回来同样的 pending）也不能重复弹窗。
  mounter.render({ view: 'page' });
  mounter.render({ view: 'page' });
  assert.equal(environment.opened.length, 1);
});

test('page 视图（已连接）：身份/权限/凭据引用 + 断开按钮', async () => {
  const environment = createEnvironment({
    responses: {
      '/status': ok(CONNECTED),
      '/peek': ok(CONNECTED),
      '/disconnect': ok({ ok: true, ...DISCONNECTED }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const tree = mounter.render({ view: 'page' });

  const text = textOf(tree);
  assert.match(text, /已连接/);
  assert.match(text, /octocat/);
  assert.match(text, /read:org, repo/);
  assert.match(text, /GITHUB_TOKEN/);

  // 非主按钮必须用真实存在的 variant（secondary 不存在，会退化成无边框纯文字）。
  const refresh = findButton(tree, '刷新状态', environment.primitives.Button);
  assert.equal(refresh.props.variant, 'outline');

  const disconnect = findButton(tree, '断开', environment.primitives.Button);
  disconnect.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.ok(environment.calls.some((call) => call.path === '/disconnect' && call.method === 'POST'));
});

test('错误路径：fetch 抛错、非 JSON 5xx、都显示出来且不崩', async () => {
  const thrown = createEnvironment({
    responses: {
      '/status': () => {
        throw new Error('boom');
      },
      '/peek': () => {
        throw new Error('boom');
      },
    },
  });
  thrown.load();
  const first = mountCard(thrown, { view: 'page' });
  await thrown.settle();
  first.mounter.render({ view: 'page' });
  assert.match(textOf(first.mounter.tree), /出错了：boom/);

  const http500 = createEnvironment({
    responses: { '/status': () => ({ status: 500, payload: {} }), '/peek': () => ({ status: 500, payload: {} }) },
  });
  http500.load();
  const second = mountCard(http500, { view: 'page' });
  await http500.settle();
  second.mounter.render({ view: 'page' });
  assert.match(textOf(second.mounter.tree), /出错了：HTTP 500/);
});

test('宿主报的 status.error 也会显示（例如设备码过期）', async () => {
  const payload = { status: { connected: false, error: '设备码已过期，请重新连接。' }, config: { refName: 'GITHUB_TOKEN', scopes: 'repo' } };
  const environment = createEnvironment({ responses: { '/status': ok(payload), '/peek': ok(payload) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.match(textOf(mounter.tree), /设备码已过期/);
});

test('令牌不外泄：status 里塞进来的秘密不会出现在卡片文本里', async () => {
  const payload = {
    status: { connected: true, login: 'octocat', scopes: 'repo', token: 'gho_SUPERSECRET' },
    config: { refName: 'GITHUB_TOKEN', scopes: 'repo', token: 'gho_SUPERSECRET', effectiveFlow: 'device' },
  };
  const environment = createEnvironment({ responses: { '/status': ok(payload), '/peek': ok(payload) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const text = textOf(mounter.render({ view: 'page' }));
  assert.ok(!text.includes('gho_SUPERSECRET'), '卡片不能把令牌渲染出来');
  assert.ok(!text.includes('token'), '连字段名都不该出现');
});

test('轮询：只在等待授权时开，授权完成就自己停掉', async () => {
  let peekPayload = PENDING_DEVICE;
  const environment = createEnvironment({
    responses: {
      '/status': ok(PENDING_DEVICE),
      '/peek': () => ({ status: 200, payload: peekPayload }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.equal(environment.calls.filter((call) => call.path === '/peek').length, 0, '首帧只打 /status');

  await environment.fire('interval', 1500);
  mounter.render({ view: 'page' });
  assert.equal(environment.calls.filter((call) => call.path === '/peek').length, 1);
  assert.match(textOf(mounter.tree), /ABCD-1234/);

  // 授权完成：宿主 status 变成已连接（没有 pending）→ 轮询与倒计时都该收摊。
  peekPayload = CONNECTED;
  await environment.fire('interval', 1500);
  mounter.render({ view: 'page' });
  assert.match(textOf(mounter.tree), /octocat/, '轮询到的状态要刷新界面');
  assert.equal(environment.intervalCount, 0, '没有 pending 之后不该再有循环定时器');

  const before = environment.calls.length;
  await environment.fire('interval', 1500);
  assert.equal(environment.calls.length, before, '停掉之后不能再打 /peek');
});

test('轮询：空闲（没有 pending）时一次都不打 /peek', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(DISCONNECTED), '/peek': ok(CONNECTED) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });

  assert.equal(environment.timerCount, 0);
  await environment.fire('interval', 1500);
  assert.equal(environment.calls.filter((call) => call.path === '/peek').length, 0);
  assert.match(textOf(mounter.render({ view: 'page' })), /未连接/);
});

test('轮询：/peek 瞬时失败不影响已渲染的状态', async () => {
  let fail = false;
  const environment = createEnvironment({
    responses: {
      '/status': ok(PENDING_DEVICE),
      '/peek': () => {
        if (fail) throw new Error('peek failed');
        return { status: 200, payload: CONNECTED };
      },
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  await environment.fire('interval', 1500);
  mounter.render({ view: 'page' });
  assert.match(textOf(mounter.tree), /octocat/);

  fail = true;
  await environment.fire('interval', 1500);
  assert.match(textOf(mounter.render({ view: 'page' })), /octocat/, '瞬时失败不能把状态清空');
  assert.ok(!textOf(mounter.tree).includes('出错了'), '后台轮询失败不该刷成红字');
});

test('卸载后定时器全清（轮询 + 倒计时）', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(PENDING_DEVICE), '/peek': ok(PENDING_DEVICE) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.ok(environment.timerCount >= 2, `挂载后应有轮询 + 倒计时定时器，实际 ${environment.timerCount}`);

  mounter.unmount();
  assert.equal(environment.timerCount, 0, '卸载后定时器应被清掉');

  const before = environment.calls.length;
  await environment.fire('interval', 1500);
  assert.equal(environment.calls.length, before);
});

test('详情页同时挂 summary + page 两个实例时，同一次授权只自动开一次授权页', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(PENDING_DEVICE), '/peek': ok(PENDING_DEVICE) } });
  environment.load();
  const summary = mountCard(environment, { view: 'summary' });
  const page = mountAnother(environment, { view: 'page' });
  await environment.settle();
  summary.mounter.render({ view: 'summary' });
  page.mounter.render({ view: 'page' });

  assert.equal(environment.opened.length, 1, '两个实例只能弹一次窗');
  assert.equal(environment.clipboard.filter((text) => text === 'ABCD-1234').length, 1, '剪贴板也只写一次');
  assert.match(textOf(page.mounter.tree), /ABCD-1234/);
  assert.match(textOf(summary.mounter.tree), /等待授权 · ABCD-1234/);
});

test('倒计时到 0 也不会变成负数', async () => {
  const payload = {
    status: { connected: false, pending: { ...PENDING_DEVICE.status.pending, expiresAt: Date.now() - 5_000 } },
    config: { refName: 'GITHUB_TOKEN', scopes: 'repo', effectiveFlow: 'device' },
  };
  const environment = createEnvironment({ responses: { '/status': ok(payload), '/peek': ok(payload) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.match(textOf(mounter.tree), /剩余 0:00/);
});

// ------------------------------------------------------------------ 桥接：卡片 ↔ 真端点
/**
 * 上面那些测试两边各自拿假数据：卡片喂手写的 payload，端点配假的 connection。
 * 于是**字段一漂移两边都还是绿的**（宿主改了名字、卡片读了旧名），只有真实客户端里才炸。
 * 这里把**真的** routeTable 接到卡片的 fetch 上，中间只假掉 GitHub 本身：
 * 卡片的按钮、请求、Header、状态文案，与端点的返回体、状态机、凭据写入全部是真链路。
 */
const BRIDGE_TOKEN = 'gho_BRIDGE_TOKEN_1234567890';

function bridge({ credential, engineOverrides = {} } = {}) {
  const values = new Map();
  if (credential !== undefined) values.set('GITHUB_TOKEN', credential);
  const calls = [];
  const engine = {
    createTransport: () => ({ host: 'github.com' }),
    requestDeviceCode: async () => {
      calls.push('requestDeviceCode');
      return {
        deviceCode: 'device-code',
        userCode: 'WXYZ-9876',
        verificationUri: 'https://github.com/login/device',
        authorizeUrl: 'https://github.com/login/device?user_code=WXYZ-9876',
        expiresIn: 899,
        interval: 5,
      };
    },
    pollForToken: async () => {
      calls.push('pollForToken');
      return { ok: true, token: BRIDGE_TOKEN };
    },
    verifyToken: async (_transport, token) => {
      calls.push('verifyToken');
      return token === BRIDGE_TOKEN
        ? { ok: true, login: 'bridge-user', scopes: ['repo', 'read:org'] }
        : { ok: false, detail: 'HTTP 401' };
    },
    startCallbackFlow: async () => ({ ok: true, token: BRIDGE_TOKEN }),
    ...engineOverrides,
  };
  const credentials = {
    values,
    resolve: async (ref) => (values.has(ref) ? { value: values.get(ref) } : undefined),
    set: async (ref, value) => void values.set(ref, value),
    unset: async (ref) => void values.delete(ref),
  };
  const connection = createConnection({
    config: { refName: 'GITHUB_TOKEN', scopes: 'repo read:org', flow: 'device', clientId: 'cid' },
    credentials,
    engine,
    logger: { info() {}, warn() {} },
  });
  const routes = routeTable({ connection, getOrigin: () => 'http://127.0.0.1:1769' });

  /**
   * 把真端点接进卡片的 fetch。
   * 注意 Origin 由这里补上：浏览器禁止 JS 自己设 Origin，真实客户端里是浏览器加的 ——
   * 补上它才等于「在同源页面里点按钮」，也才真的过得了路由的双条件校验。
   */
  const responses = {};
  for (const route of routes) {
    responses[route.path.replace('/dsh-github-connect', '')] = async (options = {}) => {
      let captured;
      await route.handler(
        {
          method: options.method ?? 'GET',
          headers: { ...(options.headers ?? {}), 'x-dsh-github-connect': '1', origin: 'http://127.0.0.1:1769' },
        },
        {
          writeHead(status) {
            captured = { status };
          },
          end(body) {
            captured.body = body;
          },
        },
      );
      return { status: captured.status, payload: JSON.parse(captured.body) };
    };
  }
  return { connection, routes, responses, calls, credentials };
}

/** 可控门闩：让「授权还挂着」这个中间态可被稳定观察到（否则假 GitHub 秒回令牌，卡片直接跳到已连接）。 */
function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

test('桥接：未连接 → 点「连接 GitHub」→ 用户码可见且已复制 → 授权完成变已连接', async () => {
  const gate = deferred();
  const link = bridge({
    engineOverrides: {
      pollForToken: async () => gate.promise,
    },
  });
  const environment = createEnvironment({ responses: link.responses });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  // 初始状态来自真实 /status（真状态机 + 真端点）。
  assert.match(textOf(mounter.tree), /未连接/);

  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  assert.ok(connect !== undefined, '页面上应有「连接 GitHub」按钮');
  connect.props.onClick();
  await environment.settle();

  // 授权进行中：用户码来自真实 /start 的返回体，授权页自动打开、用户码已复制。
  const text = textOf(mounter.tree);
  assert.match(text, /WXYZ-9876/, `用户码必须取自真实 /start 的返回体：${text}`);
  assert.ok(
    environment.opened.some((entry) => entry.url.includes('user_code=WXYZ-9876')),
    '必须自动打开带用户码的授权页',
  );
  assert.ok(environment.clipboard.includes('WXYZ-9876'), '用户码必须进剪贴板');

  // 授权完成：真状态机拿到令牌、写进凭据、状态变已连接。
  gate.resolve({ ok: true, token: BRIDGE_TOKEN });
  await environment.settle();
  assert.equal(link.credentials.values.get('GITHUB_TOKEN'), BRIDGE_TOKEN, '令牌必须写进凭据（走真状态机）');

  await environment.fire('interval', 1500);
  const after = textOf(mounter.tree);
  assert.match(after, /已连接/);
  assert.match(after, /bridge-user/, '身份来自真实验证结果');
  assert.equal(environment.intervalCount, 0, '连上之后必须停掉轮询');
});

test('桥接：已连接时挂载卡片，直接显示身份（不需要点击、不弹窗）', async () => {
  const link = bridge({ credential: BRIDGE_TOKEN });
  const environment = createEnvironment({ responses: link.responses });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  const text = textOf(mounter.tree);
  assert.match(text, /已连接/);
  assert.match(text, /bridge-user/);
  assert.ok(text.includes('repo, read:org') || text.includes('read:org, repo'), `权限文案应可读：${text}`);
  assert.equal(environment.opened.length, 0, '已连接不该弹授权页');
  assert.equal(environment.intervalCount, 0, '没有进行中的授权就不该轮询');
});

test('桥接：卡片的每个请求都带了路由要求的自定义头（两边不能各改一套）', async () => {
  const link = bridge();
  const environment = createEnvironment({ responses: link.responses });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  connect.props.onClick();
  await environment.settle();

  assert.ok(environment.calls.length >= 3, `至少 status + start + peek：${environment.calls.length}`);
  for (const call of environment.calls) {
    assert.equal(
      call.headers?.['x-dsh-github-connect'],
      '1',
      `${call.path} 少了 ${'x-dsh-github-connect'}，真实路由会 403`,
    );
  }
});

test('桥接：断开会真的删掉凭据，卡片回到未连接', async () => {
  const link = bridge({ credential: BRIDGE_TOKEN });
  const environment = createEnvironment({ responses: link.responses });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  assert.match(textOf(mounter.tree), /已连接/);

  const disconnect = findButton(mounter.tree, '断开', environment.primitives.Button);
  assert.ok(disconnect !== undefined, '已连接时应有「断开」按钮');
  disconnect.props.onClick();
  await environment.settle();

  assert.equal(link.credentials.values.has('GITHUB_TOKEN'), false, '凭据引用必须被删除');
  assert.match(textOf(mounter.tree), /未连接/);
});

test('卡片页脚显示自身版本号，且与 package.json 一致', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declared = /const VERSION = "([^"]+)"/.exec(SOURCE);
  assert.ok(declared !== null, 'lib/client.js 必须声明 VERSION');
  assert.equal(
    declared[1],
    manifest.version,
    `卡片版本 ${declared[1]} 与 package.json ${manifest.version} 不一致（改一处要同步另一处）`,
  );

  const environment = createEnvironment({ responses: { '/status': ok(DISCONNECTED), '/peek': ok(DISCONNECTED) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  assert.match(
    textOf(mounter.tree),
    new RegExp(`dsh-github-connect v${manifest.version.replaceAll('.', '\\.')}`),
    '页脚必须能让人一眼看出看到的是哪一版',
  );
});
