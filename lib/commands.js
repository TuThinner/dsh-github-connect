/**
 * 人机斜杠命令：/github-connect、/github-status、/github-disconnect。
 *
 * 存在的理由：GUI 卡片只在 web 客户端里有；TUI / headless / 其他客户端没有卡片，
 * 但都有命令面板。把同一套连接状态机挂到命令上，插件才算在任意客户端都可用。
 *
 * @module dsh-github-connect/commands
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 把一条消息注入会话，让模型/用户知道后台授权的结果。 */
function notify(agent, text) {
  try {
    agent?.inject?.(text);
  } catch {
    /* 注入失败不影响授权本身 */
  }
}

const describeStatus = (status, refName) => {
  if (status.connected === true) {
    return [
      `GitHub：已连接 ${status.login ?? '(身份未知)'}`,
      `  权限：${status.scopes ?? '(未报告)'}`,
      `  凭据引用：${refName}`,
    ].join('\n');
  }
  const lines = ['GitHub：未连接'];
  if (status.error !== undefined) lines.push(`  最近一次失败：${status.error}`);
  if (status.pending !== undefined) {
    lines.push(`  进行中：用户码 ${status.pending.userCode || '(无需码)'}，${status.pending.authorizeUrl}`);
  }
  lines.push('  用 /github-connect 开始浏览器授权。');
  return lines.join('\n');
};

/** 后台等待一次授权收尾，并把结果注入会话。 */
async function follow(connection, agent, deadline) {
  while (Date.now() < deadline) {
    await sleep(2000);
    const status = connection.peek();
    if (status.connected === true) {
      notify(
        agent,
        `GitHub 已连接：${status.login ?? '(身份未知)'}（权限 ${status.scopes ?? '未报告'}）。现在可以直接使用 gh_* / pr_* 等 GitHub 工具。`,
      );
      return;
    }
    if (status.pending === undefined) {
      notify(agent, `GitHub 授权未完成：${status.error ?? '已取消'}`);
      return;
    }
  }
  notify(agent, 'GitHub 授权等待超时（设备码有效期约 15 分钟）。重新运行 /github-connect 即可。');
}

/**
 * 注册本插件的命令。
 * @param commands - host 命令注册表（ctx.commands）。
 * @param connection - {@link createConnection} 的返回值。
 * @returns 注册句柄数组（交给 ctx.effect 回收）。
 */
export function registerCommands(commands, connection) {
  return [
    commands.register({
      name: 'github-connect',
      description: '用浏览器授权连接 GitHub（设备授权；不需要粘贴 Token）',
      input: { hint: '(无参数)' },
      handler: async (invocation) => {
        const summary = connection.configSummary();
        const started = await connection.start();
        if (started.ok !== true) {
          return { kind: 'error', text: `无法开始 GitHub 授权：${started.error}` };
        }
        const pending = started.pending;
        void follow(connection, invocation.agent, pending?.expiresAt ?? Date.now() + 900_000);

        if (pending?.flow === 'callback') {
          return {
            kind: 'success',
            text: [
              'GitHub 授权（本地回调流程，不需要输入任何码）：',
              `1. 在浏览器打开：${pending.authorizeUrl}`,
              '2. 确认是你本人并点 Authorize —— 浏览器会把结果直接送回本机插件。',
              '完成后会自动写入凭据，这里会收到通知。',
            ].join('\n'),
          };
        }
        return {
          kind: 'success',
          text: [
            `GitHub 授权（设备授权，权限：${summary.scopes}）：`,
            `1. 在浏览器打开：${pending?.authorizeUrl ?? pending?.verificationUri}`,
            `2. 用户码：${pending?.userCode ?? '(未取到)'}（地址里已带码；若输入框为空，粘贴它）`,
            '3. 确认是你本人并点 Authorize。',
            '完成后插件会自动把令牌写进凭据库，这里会收到通知。',
          ].join('\n'),
        };
      },
    }),
    commands.register({
      name: 'github-status',
      description: '显示 GitHub 连接状态（身份、权限、凭据引用）',
      input: { hint: '(无参数)' },
      handler: async () => {
        const status = await connection.status();
        return { kind: 'success', text: describeStatus(status, connection.configSummary().refName) };
      },
    }),
    commands.register({
      name: 'github-disconnect',
      description: '断开 GitHub：删除凭据库里的令牌引用',
      input: { hint: '(无参数)' },
      handler: async () => {
        const refName = connection.configSummary().refName;
        const result = await connection.disconnect();
        if (result.ok !== true) return { kind: 'error', text: `断开失败：${result.error}` };
        return {
          kind: 'success',
          text: `已断开：删除了凭据引用 ${refName}。要再次连接用 /github-connect；如需在 GitHub 侧彻底撤销，见 https://github.com/settings/applications`,
        };
      },
    }),
  ];
}
