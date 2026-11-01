/**
 * 逐个入口探测 github.com 的 /login/device/code 是否可用，用来维护
 * lib/config.js 里的 DEFAULT_IP_CANDIDATES（本机 DNS 解析到的 github.com 是黑洞）。
 *
 * 用法：node tools/probe-device-code.mjs [ip ...]
 * 不带参数时用 lib/config.js 的默认列表 + 几个常见 GitHub 段地址。
 */
import { createTransport } from '../lib/oauth.js';
import { DEFAULT_IP_CANDIDATES } from '../lib/config.js';

const candidates = process.argv.slice(2);
const list =
  candidates.length > 0
    ? candidates
    : [
        ...DEFAULT_IP_CANDIDATES,
        '140.82.112.5',
        '140.82.113.5',
        '140.82.114.5',
        '140.82.116.5',
        '140.82.121.3',
        '20.205.243.166',
        '20.205.243.168',
        '20.27.177.113',
      ];

const mask = (value) => (typeof value === 'string' && value.length > 4 ? `${value.slice(0, 4)}…(${value.length})` : String(value));

/** 走一个「只认这个入口」的 transport，隔离每个 IP 的结果。 */
async function probe(label, options) {
  const transport = createTransport({
    host: 'github.com',
    protocol: 'https:',
    ipCandidates: [],
    timeoutMs: 8_000,
    preferDirect: true,
    ...options,
  });
  const started = Date.now();
  try {
    const response = await transport.post('/login/device/code', {
      client_id: '178c6fc778ccc68e1d6a',
      scope: 'repo read:org',
    });
    const body = response.json ?? {};
    const elapsed = Date.now() - started;
    const ok = response.status === 200 && typeof body.user_code === 'string';
    console.log(
      `${ok ? 'OK  ' : 'BAD '} ${label.padEnd(28)} ${String(response.status).padEnd(4)} ${String(elapsed).padStart(5)}ms  ` +
        `user_code=${mask(body.user_code)} verification_uri=${body.verification_uri ?? '-'}`,
    );
    return ok;
  } catch (error) {
    const elapsed = Date.now() - started;
    console.log(`${'ERR '} ${label.padEnd(28)} ---- ${String(elapsed).padStart(5)}ms  ${error?.code ?? ''} ${String(error?.message ?? error).slice(0, 90)}`);
    return false;
  }
}

console.log(`github.com 直连（DNS 结果）与备用入口探测，共 ${list.length + 1} 个入口：\n`);
const direct = await probe('direct (DNS)', {});
let working = 0;
for (const ip of list) {
  // eslint-disable-next-line no-await-in-loop
  const ok = await probe(ip, { preferDirect: false, ipCandidates: [ip] });
  if (ok) working += 1;
}

console.log(`\n直连可用：${direct}；备用入口可用：${working}/${list.length}`);
console.log('把可用的那些填进 lib/config.js 的 DEFAULT_IP_CANDIDATES（建议保留 4~6 个）。');
