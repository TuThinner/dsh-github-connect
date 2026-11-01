/**
 * 真网络状态体检：用**真实引擎 + 真实凭据**跑一遍连接状态机，回答
 * 「授权成功之后，状态会不会自己翻回未连接」。
 *
 * 它只读凭据、只发校验请求（`GET /user`），不会写入或打印任何令牌。
 * 覆盖的是现场故障：api 主机的校验被错 vhost 入口的 301 截胡 → 旧的 refresh() 把它
 * 当成「未连接」→ 卡片在插件列表里显示未连接。
 *
 * 用法（凭据库位置由 DSH_HOME 决定，仓库里不写死任何本机路径）：
 *   node tools/verify-live-state.mjs [--ref GITHUB_TOKEN]     # 需要已设置 DSH_HOME（或 --home）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as engine from '../lib/oauth.js';
import { createConnection } from '../lib/connection.js';
import { normalizeConfig } from '../lib/config.js';

const argOf = (key) => (process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : undefined);
const refName = argOf('--ref') ?? 'GITHUB_TOKEN';
const home = argOf('--home') ?? process.env.DSH_HOME;
if (home === undefined) {
  console.log('需要 --home <DSH 安装目录> 或先设好 DSH_HOME（凭据库在 <DSH_HOME>\\.credentials.yaml）。');
  process.exit(2);
}

let token;
try {
  const text = readFileSync(join(home, '.credentials.yaml'), 'utf8');
  token = text.match(new RegExp(`^\\s{2}${refName}:\\s*(\\S+)\\s*$`, 'm'))?.[1];
} catch (error) {
  console.log(`读凭据失败：${error.message}`);
}
if (token === undefined) {
  console.log(`凭据库里没有 ${refName}，无法做体检。`);
  process.exit(1);
}

let failures = 0;
const check = (label, ok, detail = '') => {
  process.stdout.write(`${ok ? '  ✔' : '  ✘'} ${label}${detail === '' ? '' : ` — ${detail}`}\n`);
  if (!ok) failures += 1;
};

// 假的 credentials seam：只读，值来自真实凭据库（内容不打印）。
const values = new Map([[refName, token]]);
const credentials = {
  resolve: async (ref) => (values.has(ref) ? { value: values.get(ref), source: 'file' } : undefined),
  set: async () => {
    throw new Error('体检不写入凭据');
  },
  unset: async () => {
    throw new Error('体检不删除凭据');
  },
};

// 包一层引擎，记录每个 transport 拿到的备用入口列表。
const transports = [];
const instrumented = {
  ...engine,
  createTransport: (options) => {
    transports.push({ host: options.host, ipCandidates: options.ipCandidates });
    return engine.createTransport(options);
  },
};

const config = normalizeConfig({ refName });
const connection = createConnection({ config, credentials, engine: instrumented, logger: undefined });

process.stdout.write(`真实状态体检：凭据 ${refName}（${token.length} 字符，内容不打印）\n\n=== 状态机 ===\n`);
const warmed = await connection.warmup();
check('warmup 后已连接', warmed.connected === true, JSON.stringify(warmed));
check('身份校验通过', warmed.verified === true, `login=${warmed.login ?? '(未校验)'} scopes=${warmed.scopes ?? '-'}`);

// 现场故障就是「再读一次状态」翻的车，所以连读三次。
for (const round of [1, 2, 3]) {
  // eslint-disable-next-line no-await-in-loop
  const status = await connection.status();
  check(`第 ${round} 次 status() 仍为已连接且已校验`, status.connected === true && status.verified === true, JSON.stringify(status.status ?? status));
}
const peeked = await connection.peek();
check('peek()（卡片轮询用，不联网）保持已连接', peeked.connected === true, JSON.stringify({ connected: peeked.connected, verified: peeked.verified }));

process.stdout.write('\n=== 主机与备用入口分配 ===\n');
const api = transports.find((entry) => entry.host === config.apiHost);
const github = transports.find((entry) => entry.host === config.githubHost);
check(`api 主机（${config.apiHost}）不套 github 的备用 IP`, api !== undefined && (api.ipCandidates ?? []).length === 0, JSON.stringify(api?.ipCandidates));
check(`github 主机（${config.githubHost}）用 github 的备用 IP`, github === undefined || (github.ipCandidates ?? []).length > 0, `${(github?.ipCandidates ?? []).length} 个`);

process.stdout.write(`\n${failures === 0 ? '真实状态体检全部通过 ✔（授权成功后状态不会再自己翻回未连接）' : `${failures} 项未通过 ✘`}\n`);
process.exit(failures === 0 ? 0 : 1);
