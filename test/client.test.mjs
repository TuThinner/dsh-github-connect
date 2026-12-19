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
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(String(value));
      return;
    }
    if (value === null || value === undefined || typeof value !== 'object' || value.$$el !== true) return;
    visit(value.props.children);
  };
  visit(node);
  return parts.join(' ');
}

/** 去掉指定类型的节点，拿到真正会出现在该层 DOM 的文本（弹窗关闭时不展示正文）。 */
function withoutType(node, type) {
  if (Array.isArray(node)) {
    return node.map((child) => withoutType(child, type)).filter((child) => child !== null && child !== undefined);
  }
  if (node === null || node === undefined || typeof node !== 'object' || node.$$el !== true) return node;
  if (node.type === type) return null;
  return { ...node, props: { ...node.props, children: withoutType(node.props.children, type) } };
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
function createEnvironment({ responses = {}, openMode = 'ok', protocol = 'http:' } = {}) {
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
        const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
        calls.push({ url: String(url), path, method: options.method ?? 'GET', headers: options.headers, body });
        const lookup = path.split('?')[0];
        const handler = responses[lookup === '' ? '/' : lookup];
        if (handler === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'HTTP 404' }) };
        const result = await (typeof handler === 'function' ? handler({ method: options.method ?? 'GET', headers: options.headers, body }) : handler);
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
            if (openMode === 'throw') throw new Error('popup blocked');
            // 被弹窗拦截时，浏览器会让 window.open 返回 null。
            return openMode === 'null' ? null : { closed: false };
          },
        },
        fetch: fetchStub,
        // 页面 origin：普通浏览器是 http:，DSH 桌面壳是 dsh-app:。
        location: { protocol },
        navigator: {
          clipboard: { writeText: async (text) => void clipboard.push(text) },
          // 测试里默认「不是手势」：这正是原来那套 effect 里自动打开会失败的场景。
          userActivation: { isActive: false },
        },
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
      assert.equal(environment.injectedInto, 'plugins.bundle.config');
      card = slotComponent;
      environment.component = card;
      environment.plugin = plugin;
      environment.ctx = ctx;
      return card;
    },
  };

  environment.primitives = {
    Button: function Button(props) {
      return createElement(
        'button',
        {
          disabled: props.disabled,
          onClick: props.onClick,
          'data-variant': props.variant,
          className: props.className,
          'aria-haspopup': props['aria-haspopup'],
          'aria-expanded': props['aria-expanded'],
        },
        props.children,
      );
    },
    Modal: function Modal(props) {
      if (props.open !== true) return null;
      return createElement(
        'div',
        {
          role: 'dialog',
          'aria-label': props.title,
          'data-class-name': props.className,
          'data-content-class': props.contentClassName,
        },
        [props.children, props.footer],
      );
    },
    MarkdownText: function MarkdownText(props) {
      return createElement('article', { 'data-markdown-omits-html': props.omitHtml === true }, props.text);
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

/** 0.1.2 宿主的能力位：卡片据此决定「预取 + 让宿主打开」还是退回旧路径。 */
const CAPS = ['arm-prestage', 'host-open', 'connect-log', 'reachability'];
const capable = (payload) => ({ ...payload, capabilities: CAPS });

// --------------------------------------------------------------------------- 测试

test('装载契约：只 require 种子表里的名字，并按包名注册 plugins.bundle.config', () => {
  const environment = createEnvironment();
  environment.load();

  assert.deepEqual(environment.plugin.inject, ['slots', 'locale']);
  // keyed 槽位：key 必须是组合包的包名，插件页据此把卡片放进该 bundle 自己的页面。
  assert.equal(environment.slotOptions.name, 'plugins.bundle.config');
  assert.equal(environment.slotOptions.key, 'dsh-github-connect');
  assert.equal(environment.slotOptions.id, undefined, 'keyed 槽位不接受 list 槽位的 id');
  assert.equal(environment.slotOptions.locale, 'dsh-github-connect');
  assert.equal(environment.dictionaries['dsh-github-connect'].zh.title, 'GitHub 连接');
  assert.equal(environment.dictionaries['dsh-github-connect'].en.title, 'GitHub connection');
});

test('使用说明弹窗里的中英文正文与仓库 README 同步', () => {
  const block = /\/\* README_EMBED_START \*\/\n\t\tconst README_TEXT = (\{.*\});\n\t\t\/\* README_EMBED_END \*\//.exec(SOURCE);
  assert.ok(block !== null, 'lib/client.js 必须有 README 嵌入标记');
  const embedded = JSON.parse(block[1]);
  const normalize = (text) => text.replaceAll('\r\n', '\n');
  assert.equal(embedded.zh, normalize(readFileSync(new URL('../README.zh.md', import.meta.url), 'utf8')));
  assert.equal(embedded.en, normalize(readFileSync(new URL('../README.md', import.meta.url), 'utf8')));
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
  assert.match(textOf(tree), /正在检查连接…/, '首次读取状态时不能闪现「未连接」');
  assert.match(textOf(tree), /检查中/);
  assert.equal(findButton(tree, '连接 GitHub', environment.primitives.Button), undefined, '加载时还不提供错误的主操作');
  await environment.settle();
  const readyTree = mounter.render({ view: 'page' });
  assert.match(textOf(readyTree), /将打开浏览器完成授权/);

  const button = findButton(readyTree, '连接 GitHub', environment.primitives.Button);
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

test('详情页首屏：只显示状态、主操作与按需入口，不再铺开说明文字', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(DISCONNECTED), '/peek': ok(DISCONNECTED) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const tree = mounter.render({ view: 'page' });
  const visibleText = textOf(withoutType(tree, environment.primitives.Modal));

  assert.match(visibleText, /未连接/);
  assert.match(visibleText, /连接 GitHub 账号/);
  assert.match(visibleText, /连接 GitHub/);
  assert.match(visibleText, /使用说明/);
  assert.match(visibleText, /排查问题/);
  assert.doesNotMatch(visibleText, /使用方式/);
  assert.doesNotMatch(visibleText, /Authorize/, '操作步骤移到 README，不在首屏堆叠');
  assert.doesNotMatch(visibleText, /\/github-connect/, '命令入口放在 README 和排查信息里');

  let diagnostics;
  let modal;
  walk(tree, (element) => {
    if (element.type === 'details') diagnostics = element;
    if (element.type === environment.primitives.Modal) modal = element;
  });
  assert.ok(diagnostics !== undefined, '应有折叠的排查问题区域');
  assert.equal(diagnostics.props.open, undefined, '排查问题默认折叠');
  assert.equal(diagnostics.props.className, 'dsh-gc-diag');
  assert.ok(modal !== undefined);
  assert.equal(modal.props.open, false, '使用说明弹窗初始关闭');
  assert.equal(modal.props.className, 'dsh-gc-readme-dialog');
});

test('加载失败：状态与空态可区分，显示原因并可原地重试', async () => {
  let fail = true;
  const environment = createEnvironment({
    responses: {
      '/status': () => {
        if (fail) throw new Error('network down');
        return { status: 200, payload: DISCONNECTED };
      },
      '/peek': ok(DISCONNECTED),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });
  const failedText = textOf(mounter.tree);
  assert.match(failedText, /无法读取连接状态/);
  assert.match(failedText, /读取失败/);
  assert.match(failedText, /出错了：network down/);
  assert.doesNotMatch(failedText, /未连接/);
  const retry = findButton(mounter.tree, '重试', environment.primitives.Button);
  assert.ok(retry !== undefined, '读取失败应提供重试');
  assert.equal(retry.props.variant, 'primary');

  fail = false;
  retry.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.match(textOf(mounter.tree), /未连接/);
  assert.match(textOf(mounter.tree), /连接 GitHub/);
  assert.match(textOf(mounter.tree), /排查问题/);
});

test('使用说明：点击后打开弹窗，展示内嵌的完整 README，关闭后首屏仍然简洁', async () => {
  const environment = createEnvironment({ responses: { '/status': ok(DISCONNECTED), '/peek': ok(DISCONNECTED) } });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  const guide = findButton(mounter.tree, '使用说明', environment.primitives.Button);
  assert.ok(guide !== undefined, '首屏应有「使用说明」入口');
  assert.equal(guide.props['aria-haspopup'], 'dialog');
  assert.equal(guide.props['aria-expanded'], false);
  guide.props.onClick();
  await environment.settle();
  let modal;
  let markdown;
  walk(mounter.render({ view: 'page' }), (element) => {
    if (element.type === environment.primitives.Modal) modal = element;
    if (element.type === environment.primitives.MarkdownText) markdown = element;
  });
  assert.ok(modal !== undefined);
  assert.equal(modal.props.open, true);
  assert.equal(modal.props.title, '使用说明');
  assert.match(markdown.props.text, /^# dsh-github-connect/);
  assert.match(markdown.props.text, /## 快速开始/);
  assert.equal(markdown.props.omitHtml, true);

  const close = modal.props.footer;
  assert.ok(close !== undefined && close.props.children === '关闭', '弹窗应有明确的关闭按钮');
  close.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.equal(textOf(withoutType(mounter.tree, environment.primitives.Modal)).includes('## 快速开始'), false);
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

test('关键需求：点「连接 GitHub」时由宿主打开授权页（不再依赖 effect 里的 window.open）', async () => {
  const armedAt = Date.now() + 600_000;
  const pending = { ...PENDING_DEVICE.status.pending, attempt: 'a0000001', expiresAt: armedAt };
  const environment = createEnvironment({
    responses: {
      '/status': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/peek': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/arm': ok({
        ok: true,
        flow: 'device',
        prestaged: true,
        armed: { attempt: 'a0000001', userCode: 'ABCD-1234', authorizeUrl: pending.authorizeUrl, expiresAt: armedAt },
        status: { connected: false },
        config: DISCONNECTED.config,
      }),
      '/open': ok({ ok: true, opened: true, method: 'rundll32' }),
      '/claim': ok({ ok: true, pending, status: { connected: false, pending } }),
      '/event': ok({ ok: true }),
      '/log': ok({ ok: true, entries: [], meta: { available: true, file: 'C:/logs/connect-2026-11-15.jsonl' } }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  mounter.render({ view: 'page' });

  // 一进页面就预取设备码（点连接时授权 URL 已经在手里）。
  assert.equal(environment.calls.filter((call) => call.path === '/arm').length, 1, '挂载时预取一次设备码');
  assert.match(textOf(mounter.tree), /已预取授权码/);
  assert.equal(environment.opened.length, 0, '预取不应该打开任何页面（用户还没点）');

  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  assert.ok(connect !== undefined);
  connect.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });

  const opens = environment.calls.filter((call) => call.path === '/open');
  assert.equal(opens.length, 1, '点一次连接只打开一次授权页');
  assert.equal(opens[0].method, 'POST');
  assert.equal(opens[0].body.url, 'https://github.com/login/device?user_code=ABCD-1234');
  assert.equal(environment.opened.length, 0, '宿主能打开时不该再走 window.open（会开两个页面）');

  const claims = environment.calls.filter((call) => call.path === '/claim');
  assert.equal(claims.length, 1, '打开之后要认领预取码开始等授权');
  assert.equal(claims[0].body.attempt, 'a0000001');

  assert.match(textOf(mounter.tree), /ABCD-1234/, '用户码要显示出来');
  assert.ok(environment.clipboard.includes('ABCD-1234'), '用户码要进剪贴板（授权页输入框为空时能直接粘）');
});

test('宿主打开失败时退回 window.open，并把失败如实说出来', async () => {
  const environment = createEnvironment({
    responses: {
      '/status': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/peek': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/arm': ok({ ok: false, error: 'github.com 不可达' }),
      '/start': ok({ ok: true, flow: 'device', pending: { ...PENDING_DEVICE.status.pending, attempt: 'a2' }, config: DISCONNECTED.config }),
      '/open': ok({ ok: true, opened: false, method: 'rundll32', error: '启动 rundll32 失败：EPERM' }),
      '/event': ok({ ok: true }),
      '/log': ok({ ok: true, entries: [], meta: { available: true } }),
    },
    openMode: 'null',
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  // 预取失败也要让用户知道，并且点击时还能再试一次（走 /start）。
  assert.match(textOf(mounter.tree), /预取授权码失败/);

  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  connect.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });

  assert.equal(environment.opened.length, 1, '宿主开不了时用 window.open 兜底');
  const text = textOf(mounter.tree);
  assert.match(text, /没能自动打开授权页/, 'window.open 返回 null（被拦）时必须说失败，不能假装成功');
  assert.match(text, /打开授权页/);
});

test('日志面板：显示每一步、日志文件路径，并能刷新', async () => {
  const entries = [
    { seq: 1, ms: Date.now() - 5000, time: new Date().toISOString(), level: 'info', event: 'arm.ok', message: '已预取设备码 ABCD-1234' },
    { seq: 2, ms: Date.now() - 3000, time: new Date().toISOString(), level: 'warn', event: 'network.fail', message: '授权页主机不可达：tls-reset' },
  ];
  const environment = createEnvironment({
    responses: {
      '/status': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/peek': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/arm': ok({ ok: true, armed: undefined }),
      '/log': ok({ ok: true, entries, meta: { available: true, file: '<DSH_HOME>/logs/dsh-github-connect/connect-2026-11-15.jsonl' } }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  const text = textOf(mounter.render({ view: 'page' }));

  assert.match(text, /连接日志/);
  assert.match(text, /已预取设备码 ABCD-1234/);
  assert.match(text, /授权页主机不可达/);
  assert.match(text, /connect-2026-11-15\.jsonl/, '要能看到日志文件在哪');

  const before = environment.calls.filter((call) => call.path.startsWith('/log')).length;
  const refresh = findButton(mounter.tree, '刷新日志', environment.primitives.Button);
  assert.ok(refresh !== undefined, '日志面板要有刷新按钮');
  refresh.props.onClick();
  await environment.settle();
  assert.ok(environment.calls.filter((call) => call.path.startsWith('/log')).length > before, '点了刷新要重新读日志');
});

test('旧宿主（没有 0.1.2 能力位）不预取、走旧打开方式，并在卡片上明说需要重启', async () => {
  const environment = createEnvironment({
    responses: {
      '/status': ok(DISCONNECTED),
      '/peek': ok(DISCONNECTED),
      '/start': ok({ ok: true, flow: 'device', pending: { ...PENDING_DEVICE.status.pending }, config: DISCONNECTED.config }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  assert.match(textOf(mounter.tree), /宿主还是旧版本/);
  assert.equal(environment.calls.filter((call) => call.path === '/arm').length, 0, '旧宿主没有 /arm，不该去撞 404');

  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  connect.props.onClick();
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.equal(environment.opened.length, 1, '旧宿主只能用 window.open');
});

test('旧宿主 + 桌面壳：点击当下同步打开（不等 /start），且只开一个页面', async () => {
  const environment = createEnvironment({
    protocol: 'dsh-app:',
    responses: {
      '/status': ok(DISCONNECTED),
      '/peek': ok(DISCONNECTED),
      // /start 故意慢 30ms：证明页面是在点击的同一个任务里打开的，不是等它回来才开。
      '/start': async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { status: 200, payload: { ok: true, flow: 'device', pending: { ...PENDING_DEVICE.status.pending }, config: DISCONNECTED.config } };
      },
      '/event': ok({ ok: true }),
    },
    // 桌面壳里 window.open 一定返回 null（壳转 shell.openExternal 后 deny），不能算失败。
    openMode: 'null',
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();

  const connect = findButton(mounter.tree, '连接 GitHub', environment.primitives.Button);
  connect.props.onClick();
  // 还没等任何请求回来，页面就应该已经交给系统浏览器了。
  assert.equal(environment.opened.length, 1, '点击当下就要同步打开');
  assert.match(environment.opened[0].url, /\/login\/device$/, '还没有码时先打开设备页');

  // /start 故意慢 30ms，要等真实计时器过去再断言后续状态。
  await new Promise((resolve) => setTimeout(resolve, 80));
  await environment.settle();
  mounter.render({ view: 'page' });
  assert.equal(environment.opened.length, 1, '/start 回来后不能再开第二个页面');
  const text = textOf(mounter.tree);
  assert.doesNotMatch(text, /没能自动打开授权页/, '桌面壳返回 null 不等于被拦');
  assert.match(text, /ABCD-1234/, '码拿到后要显示出来');
});

test('旧宿主 + 已经在等待授权：点击直接打开带码的地址，不再申请新码', async () => {
  const environment = createEnvironment({
    protocol: 'http:',
    responses: {
      '/status': ok(PENDING_DEVICE),
      '/peek': ok(PENDING_DEVICE),
      '/cancel': ok({ ok: true, cancelled: true, ...DISCONNECTED }),
    },
  });
  environment.load();
  const { mounter } = mountCard(environment, { view: 'page' });
  await environment.settle();
  assert.equal(environment.opened.length, 0, '挂载时不该自己弹页面');

  // 等待授权状态下没有「连接 GitHub」按钮，用「再打开一次」。
  const reopen = findButton(mounter.tree, '再打开一次', environment.primitives.Button);
  assert.ok(reopen !== undefined, '等待授权时要有「再打开一次」');
  reopen.props.onClick();
  await environment.settle();
  assert.equal(environment.opened.length, 1, '点击即打开');
  assert.match(environment.opened[0].url, /user_code=ABCD-1234/, '已有码时要带上码');
  assert.equal(environment.calls.filter((call) => call.path === '/start').length, 0, '已有 pending 不该再申请新码');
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

test('详情页同时挂 summary + page 两个实例时：只预取一次、点一次只打开一次', async () => {
  const armedAt = Date.now() + 600_000;
  const pending = { ...PENDING_DEVICE.status.pending, attempt: 'a3', expiresAt: armedAt };
  const environment = createEnvironment({
    responses: {
      '/status': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/peek': ok(capable({ status: { connected: false }, config: DISCONNECTED.config })),
      '/arm': ok({
        ok: true,
        armed: { attempt: 'a3', userCode: 'ABCD-1234', authorizeUrl: pending.authorizeUrl, expiresAt: armedAt },
        status: { connected: false },
        config: DISCONNECTED.config,
      }),
      '/open': ok({ ok: true, opened: true, method: 'rundll32' }),
      '/claim': ok({ ok: true, pending, status: { connected: false, pending } }),
      '/event': ok({ ok: true }),
      '/log': ok({ ok: true, entries: [], meta: { available: true } }),
    },
  });
  environment.load();
  const summary = mountCard(environment, { view: 'summary' });
  const page = mountAnother(environment, { view: 'page' });
  await environment.settle();
  summary.mounter.render({ view: 'summary' });
  page.mounter.render({ view: 'page' });

  assert.equal(environment.calls.filter((call) => call.path === '/arm').length, 1, 'summary 实例不该再预取一次');
  assert.equal(environment.opened.length, 0, '没点击就不该打开页面');

  const connect = findButton(page.mounter.tree, '连接 GitHub', environment.primitives.Button);
  connect.props.onClick();
  await environment.settle();

  assert.equal(environment.calls.filter((call) => call.path === '/open').length, 1, '点一次只能开一个授权页');
  assert.equal(environment.opened.length, 0);
  assert.match(textOf(page.mounter.tree), /ABCD-1234/);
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
  const opened = [];
  const logEntries = [];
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
  const routes = routeTable({
    connection,
    getOrigin: () => 'http://127.0.0.1:1769',
    capabilities: CAPS,
    // 宿主侧打开器：真宿主会调系统浏览器，这里只记录「卡片真的请它开了」。
    opener: {
      open: async (url) => {
        opened.push(url);
        return { ok: true, method: 'fake-rundll32', url };
      },
    },
    log: {
      info: (event, message) => logEntries.push({ seq: logEntries.length + 1, ms: Date.now(), level: 'info', event, message }),
      warn: (event, message) => logEntries.push({ seq: logEntries.length + 1, ms: Date.now(), level: 'warn', event, message }),
      error: (event, message) => logEntries.push({ seq: logEntries.length + 1, ms: Date.now(), level: 'error', event, message }),
      recent: (limit) => logEntries.slice(-limit),
      describe: () => ({ available: true, file: 'C:/tmp/connect-log.jsonl' }),
    },
  });

  /**
   * 把真端点接进卡片的 fetch。
   * 注意 Origin 由这里补上：浏览器禁止 JS 自己设 Origin，真实客户端里是浏览器加的 ——
   * 补上它才等于「在同源页面里点按钮」，也才真的过得了路由的双条件校验。
   */
  const responses = {};
  for (const route of routes) {
    responses[route.path.replace('/dsh-github-connect', '')] = async (options = {}) => {
      let captured;
      const req = {
        method: options.method ?? 'GET',
        url: route.path,
        headers: { ...(options.headers ?? {}), 'x-dsh-github-connect': '1', origin: 'http://127.0.0.1:1769' },
        on(event, handler) {
          if (event === 'data' && options.body !== undefined) handler(Buffer.from(JSON.stringify(options.body)));
          if (event === 'end') handler();
          return req;
        },
        destroy() {},
      };
      await route.handler(req, {
        writeHead(status) {
          captured = { status };
        },
        end(body) {
          captured.body = body;
        },
      });
      return { status: captured.status, payload: JSON.parse(captured.body) };
    };
  }
  return { connection, routes, responses, calls, credentials, opened, logEntries };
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

  // 授权进行中：用户码来自真实 /start（或 /arm）的返回体，授权页交给宿主打开、用户码已复制。
  const text = textOf(mounter.tree);
  assert.match(text, /WXYZ-9876/, `用户码必须取自真实端点的返回体：${text}`);
  assert.ok(
    link.opened.some((url) => url.includes('user_code=WXYZ-9876')),
    '必须请宿主用系统浏览器打开带用户码的授权页',
  );
  assert.equal(environment.opened.length, 0, '宿主能打开时不该再走 window.open');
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
