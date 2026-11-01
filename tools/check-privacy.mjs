/**
 * 「插件里不能夹带个人配置」这件事的可执行检查。
 *
 * 为什么需要脚本而不是靠眼睛：这个仓库里混着**故意**的假令牌（测试夹具）和真实环境
 * 信息（比如本机 DSH 安装目录），靠人工分辨「哪个是真的」迟早出错。所以规则写成
 * 白名单 + 黑名单，跑一次就给出结论，并且发布工具会**强制**先跑它。
 *
 * 检查两类东西：
 *   1. 机密：真实令牌/密钥的形态（gho_/ghp_/ghs_/github_pat_/sk-…），测试夹具走白名单；
 *   2. 个人与环境：Windows 绝对路径、以及调用方显式要求禁止的字符串（登录名、机器名等）。
 *
 * 用法：
 *   node tools/check-privacy.mjs                        # 扫「发布集合」（tools/publish-set.mjs）
 *   node tools/check-privacy.mjs --payload-only         # 只扫真正装进 profile 的负载
 *   node tools/check-privacy.mjs --forbid <正则> [--forbid …]   # 追加禁止项（例如你的登录名）
 *   node tools/check-privacy.mjs --allow <精确串> [--allow …]   # 追加允许项（例如新增的假夹具）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, collect } from './publish-set.mjs';

/** 真正会被复制进 profile 的负载（这部分必须绝对干净）。 */
const PAYLOAD_PREFIXES = ['lib/', 'package.json', 'cordis.patch.yml', 'install.mjs'];

/**
 * 测试夹具白名单：这些是**故意**写出来的假令牌，字符串精确匹配才放行。
 * 新增夹具时请一起加到这里，否则检查会拦下来（这正是它该有的行为）。
 */
const ALLOWED_LITERALS = [
  'gho_FAKE_TOKEN_VALUE_1234567890',
  'gho_E2E_FAKE_TOKEN_abcdefghijklmnop',
  'gho_BRIDGE_TOKEN_1234567890',
  'gho_SECRET_MUST_NOT_LEAK',
  'gho_SUPERSECRET',
  'gho_deviceTokenPlaceholder000000000000',
  'gho_callbackTokenPlaceholder0000000000',
];

const SECRET_PATTERNS = [
  { label: 'GitHub 令牌形态', pattern: /\b(?:gho|ghp|ghs|ghu|ghr)_[A-Za-z0-9_]{8,}/g },
  { label: '细粒度令牌形态', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { label: 'OpenAI 形态密钥', pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
];

const ENV_PATTERNS = [
  { label: 'Windows 绝对路径', pattern: /(?<![A-Za-z])[A-Za-z]:\\[^\s"']*/g },
  { label: 'POSIX 家目录路径', pattern: /(?:\/home\/|\/Users\/)[A-Za-z0-9._-]+/g },
];

const args = process.argv.slice(2);
const valuesOf = (key) => {
  const out = [];
  for (let index = 0; index < args.length; index += 1) if (args[index] === key) out.push(args[index + 1]);
  return out;
};
const forbid = valuesOf('--forbid').map((source) => ({ label: `禁止项 /${source}/`, pattern: new RegExp(source, 'g') }));
const extraAllowed = valuesOf('--allow');
const allowed = new Set([...ALLOWED_LITERALS, ...extraAllowed]);
const payloadOnly = args.includes('--payload-only');

const set = collect();
const files = payloadOnly ? set.files.filter((file) => PAYLOAD_PREFIXES.some((prefix) => file === prefix || file.startsWith(prefix))) : set.files;

/** 收集一个文件里的命中项，按白名单过滤。 */
function scanFile(relPath, text, rule) {
  const hits = [];
  for (const match of text.matchAll(rule.pattern)) {
    const value = match[0];
    if (allowed.has(value)) continue;
    // 允许串是命中串的前缀时也放行（例如夹具是 `'gho_' + name` 拼出来的）。
    if ([...allowed].some((entry) => entry.length > 0 && value.startsWith(entry) && entry.endsWith('_'))) continue;
    const line = text.slice(0, match.index).split('\n').length;
    hits.push({ file: relPath, line, value });
  }
  return hits;
}

const rules = [...SECRET_PATTERNS, ...forbid, ...(payloadOnly ? [] : ENV_PATTERNS)];
const findings = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    continue; // 二进制/不可读就跳过（发布集合里没有二进制）
  }
  for (const rule of rules) {
    for (const hit of scanFile(file, text, rule)) findings.push({ ...hit, rule: rule.label });
  }
}

console.log(`扫描范围：${payloadOnly ? '安装负载' : '发布集合'}，共 ${files.length} 个文件`);
console.log(`规则：${rules.length} 条${forbid.length > 0 ? `（含 ${forbid.length} 条自定义禁止项）` : ''}，白名单 ${allowed.size} 条`);
if (!payloadOnly) {
  console.log(`本机专用、不进仓库：${set.skipped.length > 0 ? set.skipped.join(', ') : '(无)'}`);
}

if (findings.length === 0) {
  console.log(`\n结论：没有发现个人 / 环境 / 机密信息 ✔`);
  process.exit(0);
}

console.log(`\n发现 ${findings.length} 处命中（需要确认或清理）：`);
const masked = (value) => (value.length <= 12 ? value : `${value.slice(0, 8)}…${value.slice(-2)}（${value.length} 字符）`);
for (const finding of findings) {
  console.log(`  ${finding.rule}  ${finding.file}:${finding.line}  ${masked(finding.value)}`);
}
process.exit(1);
