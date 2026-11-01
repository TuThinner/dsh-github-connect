/**
 * 诊断：api.github.com 的令牌校验到底能不能通、走哪个入口能通。
 *
 * 背景：备用 IP 是 **github.com** 的地址。把它们套到 api.github.com 上，边缘节点会回
 * 301（本机实测报错 `令牌校验失败：HTTP 301`）。这个脚本逐个入口量一遍，用来决定
 * `apiIpCandidates` 该填什么。
 *
 * 令牌从 `%DSH_HOME%\.credentials.yaml` 的 `refs.<refName>` 读取，**只用于请求，绝不打印**。
 *
 * 用法：node tools/probe-api-verify.mjs [ip ...]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTransport, verifyToken } from '../lib/oauth.js';

const refName = process.argv.includes('--ref') ? process.argv[process.argv.indexOf('--ref') + 1] : 'GITHUB_TOKEN';
const explicit = process.argv.slice(2).filter((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));

const home = process.env.DSH_HOME;
if (home === undefined) {
  console.log('需要先设好 DSH_HOME（凭据库在 <DSH_HOME>\\.credentials.yaml）。');
  process.exit(2);
}
let token;
try {
  const text = readFileSync(join(home, '.credentials.yaml'), 'utf8');
  const match = text.match(new RegExp(`^\\s{2}${refName}:\\s*(\\S+)\\s*$`, 'm'));
  token = match?.[1];
} catch (error) {
  console.log(`读凭据失败：${error.message}`);
}
if (token === undefined) {
  console.log(`凭据库里没有 ${refName}，无法做校验探测。`);
  process.exit(1);
}
console.log(`凭据 ${refName} 已读到（${token.length} 字符，内容不打印）\n`);

// 候选：直连，加一批 140.82.112.0/20 里常见的 API 边缘地址。
const candidates = explicit.length > 0
  ? explicit
  : ['140.82.112.5', '140.82.112.6', '140.82.113.5', '140.82.113.6', '140.82.114.5', '140.82.114.6', '140.82.121.3', '140.82.121.6'];

const run = async (label, transport) => {
  const started = Date.now();
  try {
    const result = await verifyToken(transport, token, {});
    const ms = Date.now() - started;
    const where = transport.describe();
    console.log(
      `${result.ok ? 'OK  ' : 'BAD '} ${label.padEnd(22)} ${String(ms).padStart(6)}ms  ` +
        `${result.ok ? `login=${result.login} scopes=[${result.scopeString}]` : `detail=${result.detail}`}  ` +
        `mode=${where.mode} entry=${where.lastEntry?.host ?? '-'}`,
    );
    return result.ok;
  } catch (error) {
    console.log(`ERR  ${label.padEnd(22)} ${String(Date.now() - started).padStart(6)}ms  ${error?.message ?? error}`);
    return false;
  }
};

console.log('=== 直连 api.github.com（不套任何备用 IP）===');
const directOk = await run('direct', createTransport({ host: 'api.github.com', protocol: 'https:', ipCandidates: [], timeoutMs: 12_000, preferDirect: true }));

console.log('\n=== 备用 IP（SNI/Host 仍是 api.github.com）===');
let working = 0;
for (const ip of candidates) {
  // eslint-disable-next-line no-await-in-loop
  const ok = await run(ip, createTransport({ host: 'api.github.com', protocol: 'https:', ipCandidates: [ip], timeoutMs: 12_000, preferDirect: false }));
  if (ok) working += 1;
}
console.log(`\n直连可用：${directOk}；备用 IP 可用：${working}/${candidates.length}`);
