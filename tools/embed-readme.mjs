/**
 * 把 README 的中英文正文同步到 lib/client.js 的 README_TEXT。
 *
 * 详情页的「使用说明」弹窗不访问网络，也不用新增宿主路由：客户端半边是单文件经典脚本，
 * 所以正文随脚本一起加载。这个脚本是唯一生成入口，测试会核对嵌入内容与仓库文件一致。
 *
 * 用法：
 *   node tools/embed-readme.mjs          # 更新嵌入正文
 *   node tools/embed-readme.mjs --check  # 只检查是否同步
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLIENT = join(ROOT, 'lib', 'client.js');
const START = '/* README_EMBED_START */';
const END = '/* README_EMBED_END */';
const read = (path) => readFileSync(join(ROOT, path), 'utf8').replaceAll('\r\n', '\n');

const readme = {
  zh: read('README.zh.md'),
  en: read('README.md'),
};
const source = readFileSync(CLIENT, 'utf8');
const first = source.indexOf(START);
const last = source.indexOf(END, first);
if (first < 0 || last < 0) {
  console.error(`找不到 README 嵌入标记，检查 ${CLIENT}`);
  process.exit(1);
}

const block = [
  START,
  `\t\tconst README_TEXT = ${JSON.stringify(readme)};`,
  `\t\t${END}`,
].join('\n');
const next = `${source.slice(0, first)}${block}${source.slice(last + END.length)}`;

if (process.argv.includes('--check')) {
  if (next !== source) {
    console.error('README 嵌入正文已过期：请运行 node tools/embed-readme.mjs');
    process.exit(1);
  }
  console.log(`README 嵌入正文已同步（中文 ${readme.zh.length} 字符，英文 ${readme.en.length} 字符）`);
  process.exit(0);
}

writeFileSync(CLIENT, next, 'utf8');
const back = readFileSync(CLIENT, 'utf8');
if (back !== next) {
  console.error('写入后回读不一致，未完成同步');
  process.exit(1);
}
console.log(`已同步 README 到 lib/client.js（中文 ${readme.zh.length} 字符，英文 ${readme.en.length} 字符）`);
