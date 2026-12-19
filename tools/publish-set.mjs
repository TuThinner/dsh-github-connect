/**
 * 发布集合：哪些文件会被推到 GitHub、以及哪些被刻意排除。
 *
 * 单独抽出来是因为「发布哪些文件」和「怎么判断这些文件干净」必须是**同一份定义** ——
 * 否则检查工具扫的集合和实际推上去的集合会悄悄分叉，那还不如不检查。
 *
 * 排除的东西（都在本机存在，但一律不进仓库）：
 *   backup\          安装器给 profile manifest 做的备份 —— 里面是本机 profile 的内容
 *   tools\probe-home\ 探针复刻宿主时用的假 DSH_HOME（含它自己的 storages / 日志）
 *   *.out.txt        各脚本落盘的控制台输出
 *   *.tgz            pnpm pack 的产物（自己就是打包结果）
 *   .pack-check\     解包验证用的临时目录
 *   research\        针对本机 DSH 安装布局的调研笔记（含本机绝对路径）
 *   boot-probe.mjs / check-live-client.mjs / probe-client-graph.mjs
 *                    这三个绑定本机 Electron / asar 解包布局，脱离本机就跑不起来；
 *                    仓库里只放可移植的工具（跑法见 README）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 明确要发布的条目（目录会递归）。 */
const INCLUDE = [
  'package.json',
  'cordis.patch.yml',
  'install.mjs',
  '安装.cmd',
  '卸载.cmd',
  'README.md',
  'README.zh.md',
  'LICENSE',
  '.gitignore',
  'lib',
  'locale',
  'docs',
  'icon.svg',
  'test',
  'tools',
];

/** 即使落在 INCLUDE 的目录里也**不要**发布的条目。 */
const EXCLUDE_NAMES = new Set([
  'backup',
  'probe-home',
  '.pack-check',
  'node_modules',
  '.git',
  'research',
]);

/** 本机专用、不随仓库发布的文件（会打印出来，免得以为是漏了）。 */
const EXCLUDE_FILES = new Set([
  'boot-probe.mjs',
  'check-live-client.mjs',
  'probe-client-graph.mjs',
  'asar-identity.mjs',
  'verify-all.out.txt',
  'host-e2e.out.txt',
]);

const EXCLUDE_SUFFIX = [/\.out\.txt$/i, /\.out\.log$/i, /\.log$/i, /\.tgz$/i, /^pnpm-lock\.yaml$/i];

/** 路径是否应当排除（相对仓库根、posix 分隔）。 */
export function excluded(relPath) {
  const parts = relPath.split('/');
  for (const part of parts) if (EXCLUDE_NAMES.has(part)) return true;
  const name = parts.at(-1);
  if (EXCLUDE_FILES.has(name)) return true;
  return EXCLUDE_SUFFIX.some((pattern) => pattern.test(name));
}

/** 递归收集一个绝对路径下的所有文件，返回相对仓库根的 posix 路径。 */
function walk(absPath, out) {
  const rel = relative(ROOT, absPath).split(sep).join(posix.sep);
  if (rel !== '' && excluded(rel)) return;
  if (statSync(absPath).isDirectory()) {
    for (const entry of readdirSync(absPath)) walk(join(absPath, entry), out);
    return;
  }
  out.push(rel);
}

/**
 * 收集发布集合。
 * @returns {{ files: string[], skipped: string[], missing: string[] }}
 */
export function collect() {
  const files = [];
  const skipped = [];
  const missing = [];
  for (const entry of INCLUDE) {
    const abs = join(ROOT, entry);
    if (!existsSync(abs)) {
      // .gitignore / LICENSE 这类可选条目缺了不算错误，交回调用方决定。
      missing.push(entry);
      continue;
    }
    if (statSync(abs).isDirectory()) {
      for (const child of readdirSync(abs)) {
        const before = files.length;
        walk(join(abs, child), files);
        if (files.length === before) skipped.push(posix.join(entry, child));
      }
      continue;
    }
    if (excluded(entry)) skipped.push(entry);
    else files.push(entry);
  }
  return { files: files.sort(), skipped: skipped.sort(), missing: missing.sort() };
}

/** 读一个发布文件的原始字节。 */
export function read(relPath) {
  return readFileSync(join(ROOT, relPath));
}

/** 收集时顺手把本机专用的遗留目录也报出来（存在即提示，不报错）。 */
export function localOnlyArtifacts() {
  return ['backup', 'tools/probe-home', 'research', '.pack-check'].filter((entry) => existsSync(join(ROOT, entry)));
}
