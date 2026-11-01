/**
 * 探测「能不能自动拿到 github.com 的可用入口」。
 *
 * 背景：本机 github.com 的系统解析结果是黑洞，插件因此带了一份备用 IP 列表；
 * 但 GitHub 的边缘 IP 会变，列表必然过期（实测 2026-10-30 可用的是 140.82.121.3，
 * 到 10-31 就失效了）。这里验证 DoH（DNS over HTTPS）能不能拿到新鲜 IP，
 * 并且这些 IP 是否真的能返回设备码 —— 能的话就把 DoH 回退做进插件里。
 *
 * 用法：node tools/probe-doh.mjs
 */
import { createTransport } from '../lib/oauth.js';
import { DEFAULT_IP_CANDIDATES } from '../lib/config.js';

const CLIENT_ID = '178c6fc778ccc68e1d6a';
const DOH_ENDPOINTS = [
  ['阿里 DoH', 'https://dns.alidns.com/resolve?name=github.com&type=A', (json) => json.Answer?.map((a) => a.data)],
  ['腾讯 DoH', 'https://doh.pub/dns-query?name=github.com&type=A', (json) => json.Answer?.map((a) => a.data)],
  ['Cloudflare DoH', 'https://cloudflare-dns.com/dns-query?name=github.com&type=A', (json) => json.Answer?.map((a) => a.data)],
];

async function fetchIps(label, url, pick) {
  const started = Date.now();
  try {
    const response = await fetch(url, { headers: { accept: 'application/dns-json' } });
    const json = await response.json();
    const ips = [...new Set((pick(json) ?? []).filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)))];
    console.log(`  ${ips.length > 0 ? 'OK  ' : 'BAD '} ${label.padEnd(16)} ${String(response.status)} ${Date.now() - started}ms  ${ips.join(', ') || '(无 A 记录)'}`);
    return ips;
  } catch (error) {
    console.log(`  ERR  ${label.padEnd(16)} ${String(error?.cause?.code ?? error?.code ?? error?.message).slice(0, 70)}`);
    return [];
  }
}

/** 用「只认这个 IP」的 transport 真的申请一次设备码。 */
async function works(ip) {
  const transport = createTransport({ host: 'github.com', protocol: 'https:', ipCandidates: [ip], preferDirect: false, timeoutMs: 8_000 });
  try {
    const response = await transport.post('/login/device/code', { client_id: CLIENT_ID, scope: 'repo read:org' });
    return response.status === 200 && typeof response.json?.user_code === 'string';
  } catch {
    return false;
  }
}

console.log('1) DoH 能不能拿到 github.com 的 A 记录：');
const groups = [];
for (const [label, url, pick] of DOH_ENDPOINTS) {
  // eslint-disable-next-line no-await-in-loop
  const ips = await fetchIps(label, url, pick);
  if (ips.length > 0) groups.push({ label, ips });
}

console.log('\n2) 这些 IP 里哪些真能返回设备码（顺便复测当前静态列表）：');
const candidates = [...new Set([...groups.flatMap((group) => group.ips), ...DEFAULT_IP_CANDIDATES])];
const good = [];
for (const ip of candidates) {
  // eslint-disable-next-line no-await-in-loop
  const ok = await works(ip);
  if (ok) good.push(ip);
  console.log(`  ${ok ? '可用' : '不可用'} ${ip}`);
}

console.log(`\n结论：DoH 拿到的新 IP 可用 ${good.filter((ip) => groups.flatMap((g) => g.ips).includes(ip)).length} 个；`
  + `静态列表可用 ${good.filter((ip) => DEFAULT_IP_CANDIDATES.includes(ip)).length} 个；`
  + `合计可用 ${good.length} 个。`);
console.log(good.length > 0 ? `可用入口：${good.join(', ')}` : '当前所有入口都不可用（网络层问题，稍后再试）。');
