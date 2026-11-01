/**
 * 诊断：宿主发给浏览器的 client bundle 与工作区源文件差在哪。
 * 连抓两次，先互比（看是否有每请求变化的内容），再与源文件比。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const origin = process.argv[2] ?? 'http://127.0.0.1:1978';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const events = await fetch(`${origin}/plugins/events`, { signal: AbortSignal.timeout(5_000) });
const reader = events.body.getReader();
const decoder = new TextDecoder();
let text = '';
while (text.length < 400_000) {
  const { value, done } = await reader.read();
  if (done) break;
  text += decoder.decode(value, { stream: true });
  if (text.includes('\n\n')) break;
}
await reader.cancel().catch(() => {});
const graph = JSON.parse(text.split('\n').find((line) => line.startsWith('data:')).slice(5)).graph;
const entry = graph.entries.find((candidate) => candidate.id === 'dsh-github-connect');
const url = `${origin}/${String(entry.url).replace(/^\/+/, '')}`;

const grab = async () => Buffer.from(await (await fetch(url)).arrayBuffer());
const [a, b] = [await grab(), await grab()];
const local = readFileSync(`${ROOT}/lib/client.js`);
process.stdout.write(`URL        ${url}\n`);
process.stdout.write(`抓取 1     ${a.length} 字节\n抓取 2     ${b.length} 字节\n源文件     ${local.length} 字节\n`);
process.stdout.write(`两次抓取完全相同：${a.equals(b)}\n`);

const firstDiff = (x, y) => {
  const limit = Math.min(x.length, y.length);
  for (let index = 0; index < limit; index += 1) if (x[index] !== y[index]) return index;
  return x.length === y.length ? -1 : limit;
};

const show = (label, x, y) => {
  const at = firstDiff(x, y);
  if (at === -1) {
    process.stdout.write(`${label}：完全相同\n`);
    return;
  }
  process.stdout.write(
    `${label}：首个差异在 ${at}（长度 ${x.length} vs ${y.length}）\n` +
      `  x: ${JSON.stringify(x.subarray(Math.max(0, at - 60), at + 60).toString('utf8'))}\n` +
      `  y: ${JSON.stringify(y.subarray(Math.max(0, at - 60), at + 60).toString('utf8'))}\n`,
  );
};

show('抓取1 vs 抓取2', a, b);
show('抓取1 vs 源文件', a, local);
show('源文件 vs 抓取1(去掉尾部包装)', local, Buffer.from(a.toString('utf8').replace(/\n;?\n?\/\/# sourceMappingURL=\S*\s*$/, '')));
process.stdout.write(`抓取1 尾部 120：${JSON.stringify(a.toString('utf8').slice(-120))}\n`);
