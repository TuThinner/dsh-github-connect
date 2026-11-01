/**
 * dsh-github-connect —— host 半边（薄适配层）。
 *
 * 真正的状态机在 ./connection.js（纯逻辑、依赖注入、可离线单测），
 * OAuth 细节在 ./oauth.js（纯 Node，无 DSH 依赖）。这里只做三件事：
 *   1. 导出 Config（cordis 用它校验行配置，也是设置命名空间的来源）；
 *   2. 把连接状态机挂成节点服务 `githubConnect`，供浏览器半边 RPC 调用；
 *   3. 生命周期：加载时摸一次状态，卸载时中止进行中的授权。
 *
 * @module dsh-github-connect
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import * as engine from './oauth.js';
import { normalizeConfig } from './config.js';
import { createConnection } from './connection.js';
import { registerCommands } from './commands.js';
import { registerRoutes } from './routes.js';

export const name = 'dsh-github-connect';
export const version = '0.1.0';
export const inject = ['credentials'];

/**
 * 这一版代码有哪些行为特征。给外部（自检端点、排查脚本）用来判断
 * 「线上跑的到底是哪一代」，不必再去猜某个配置字段在不在。
 */
const FEATURES = Object.freeze([
  'device-flow',
  'callback-flow',
  'pkce',
  'ip-fallback-race',
  'preferred-entry-memo',
  'loopback-origin',
  'single-auto-open',
  'selfcheck',
]);

export function apply(ctx, config) {
  // 行配置（cordis.patch.yml / profile overrides）→ 带默认值的配置对象。
  // 这里刻意不导出 schemastery 的 Config：见 lib/config.js 顶部的说明。
  const connection = createConnection({
    config: normalizeConfig(config),
    credentials: ctx.credentials,
    engine,
    logger: ctx.logger,
  });

  /**
   * 自检要报的事实。由下面几个可选注入填充 —— 不填也照样能自检，
   * 只是对应的那一项会如实报 false。
   */
  const facts = { endpoints: false, commands: false, clientModules: false, clientModulePath: undefined };

  // 浏览器半边（以及任何插件）可以看到这七个方法；令牌与内部状态不暴露。
  // 用 provide（注册服务）而不是 set（set 只能覆盖已 provide 的值，会直接抛错）。
  // 失败也不致命：卡片走 HTTP 端点，服务只是给别的插件/工具用的。
  try {
    ctx.provide('githubConnect', {
      configSummary: connection.configSummary,
      status: connection.status,
      peek: connection.peek,
      start: connection.start,
      cancel: connection.cancel,
      refresh: connection.refresh,
      disconnect: connection.disconnect,
    });
  } catch (error) {
    ctx.logger?.warn?.('dsh-github-connect: 注册 githubConnect 服务失败：%s', error?.message ?? error);
  }

  // 浏览器半边的数据通道：挂在本机 web server 上的同源 HTTP 端点。
  // 客户端包里声明的 dsh.client.platform 是 web；非 web 客户端没有 webServer 服务，
  // 插件照样加载，功能由斜杠命令兜住。
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      facts.endpoints = true;
      return registerRoutes(webCtx.webServer, connection, selfCheck);
    }, 'dsh-github-connect: http endpoints');
  });

  // 斜杠命令：TUI / headless 客户端没有卡片时的等价入口。
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(
      () => {
        facts.commands = true;
        return registerCommands(commandCtx.commands, connection);
      },
      'dsh-github-connect: slash commands',
    );
  });

  /**
   * 客户端模块图里本插件那一份的路径（可选服务，缺了也能自检）。
   * 拿到路径之后报出**哈希**而不是仅字节数：外部就能证明「线上客户端即将渲染的
   * 就是源码里这一版卡片」，而不必去猜「字节数一样应该就是同一版」。
   */
  ctx.inject(['clientModules'], (modulesCtx) => {
    try {
      const path = modulesCtx.clientModules?.clientPath?.(name);
      if (typeof path === 'string') {
        facts.clientModules = true;
        facts.clientModulePath = path;
      }
    } catch (error) {
      ctx.logger?.warn?.('dsh-github-connect: 查询客户端模块路径失败：%s', error?.message ?? error);
    }
  });

  /** 自检信息：装载情况 + 客户端卡片模块的指纹。 */
  async function selfCheck() {
    let client = { registered: false };
    if (typeof facts.clientModulePath === 'string') {
      try {
        const bytes = readFileSync(facts.clientModulePath);
        client = {
          registered: true,
          modulePath: facts.clientModulePath,
          bytes: statSync(facts.clientModulePath).size,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      } catch (error) {
        client = { registered: true, modulePath: facts.clientModulePath, error: error?.message ?? String(error) };
      }
    }
    return {
      plugin: { name, version, features: [...FEATURES] },
      host: {
        // 能回答这个请求本身就说明本插件的行已经装载并生效。
        rowActive: true,
        credentials: true,
        endpoints: facts.endpoints,
        commands: facts.commands,
        clientModules: facts.clientModules,
      },
      client,
    };
  }

  void connection.warmup();
  ctx.on?.('dispose', () => connection.dispose());
}
