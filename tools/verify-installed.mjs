/**
 * 装到真实 profile 之后、重启客户端之前的「静态端到端」校验。
 *
 * 它做四件事：
 *   1. 校验安装足迹：local-plugins 副本、node_modules 联接、profile manifest 的依赖与 bundle 列表；
 *   2. 用 DSH 自己的 loadProfileDirectory + composeEntries 组合整棵 profile 树，
 *      确认本插件的行真的进了树、id 唯一、config 生效；
 *   3. 确认本插件依赖的宿主服务行（credentials / webServer / commands）都在树里，
 *      否则 ctx.inject 永远不触发，功能会静默失效；
 *   4. 校验客户端半边的静态契约（是经典脚本而不是 ESM；require 的名字都在种子表白名单里）。
 *
 * 用法：
 *   node tools/verify-installed.mjs [--profile <dir>] [--anchor <dsh node_modules dir>]
 * 退出码 0 = 全绿。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'dsh-github-connect';
const LOCAL_DIRNAME = 'local-plugins';

/** 客户端半边只能 require 这些裸名（运行时种子表，见 research/client-plugin-api.md §2）。 */
const SEED_MODULES = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]);

/** 本插件的 host 半边必须能拿到的服务（对应 ctx.inject / inject 数组）。 */
const REQUIRED_HOST_SERVICES = ['credentials', 'webServer', 'commands'];

const argv = process.argv.slice(2);
const valueOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
};

const profileDir = path.resolve(
  valueOf('--profile', path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'profiles', 'desktop')),
);
const sourceDir = path.resolve(valueOf('--source', path.join(path.dirname(fileURLToPath(import.meta.url)), '..')));
const workspaceRoot = path.resolve(sourceDir, '..', '..');
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');

/** dsh-app-boot 所在目录的候选位置（用来复刻 DSH 自己的组合逻辑）。 */
const anchorCandidates = [
  valueOf('--anchor', ''),
  path.join(workspaceRoot, 'work', 'app', 'dsh', 'node_modules'),
  path.join(profileDir, 'node_modules'),
  path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'node_modules'),
  path.join(dshHome, 'node_modules'),
].filter((candidate) => candidate !== '');

const anchor = anchorCandidates.find((candidate) =>
  fs.existsSync(path.join(candidate, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')),
);
if (anchor === undefined) {
  process.stdout.write(`找不到 dsh-app-boot，试过：\n  ${anchorCandidates.join('\n  ')}\n`);
  process.exit(2);
}

let failures = 0;
const check = (label, ok, detail = '') => {
  process.stdout.write(`${ok ? '  ✔' : '  ✘'} ${label}${detail === '' ? '' : ` — ${detail}`}\n`);
  if (!ok) failures += 1;
};
const section = (title) => process.stdout.write(`\n=== ${title} ===\n`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

section('安装足迹');
const manifestPath = path.join(profileDir, 'package.json');
const payloadDir = path.join(profileDir, LOCAL_DIRNAME, PACKAGE_NAME);
const linkPath = path.join(profileDir, 'node_modules', PACKAGE_NAME);
check('profile manifest 存在', fs.existsSync(manifestPath), manifestPath);
check('local-plugins 副本存在', fs.existsSync(path.join(payloadDir, 'package.json')), payloadDir);
check('node_modules 联接存在', fs.existsSync(linkPath), linkPath);

const profile = readJson(manifestPath);
check(
  '依赖已登记为 file:',
  String(profile.dependencies?.[PACKAGE_NAME] ?? '').startsWith('file:'),
  String(profile.dependencies?.[PACKAGE_NAME]),
);
check('bundles 列表包含本插件', (profile.dsh?.profile?.bundles ?? []).includes(PACKAGE_NAME));

const installed = fs.existsSync(path.join(payloadDir, 'package.json'))
  ? readJson(path.join(payloadDir, 'package.json'))
  : readJson(path.join(sourceDir, 'package.json'));
/** 没装到 profile 时，静态检查退回到工作区的源码副本。 */
const readDir = fs.existsSync(path.join(payloadDir, 'package.json')) ? payloadDir : sourceDir;
const patchFile = path.join(readDir, String(installed.dsh?.bundle?.patch ?? ''));
check('bundle patch 文件存在', fs.existsSync(patchFile), path.basename(patchFile));
check('exports["./client"] 指向存在的文件', fs.existsSync(path.join(readDir, installed.exports?.['./client']?.default ?? missing(installed))));
check('engines.dsh 声明了兼容范围', typeof installed.engines?.dsh === 'string', String(installed.engines?.dsh));
check('声明 dsh.client.platform = web', installed.dsh?.client?.platform === 'web');

function missing(pkg) {
  process.stdout.write(`      (exports["./client"] 未声明：${JSON.stringify(pkg.exports)})\n`);
  return '__missing__';
}

section(`客户端半边静态契约（读 ${path.basename(readDir)}）`);
const clientPath = path.join(readDir, 'lib', 'client.js');
const clientSource = fs.existsSync(clientPath) ? fs.readFileSync(clientPath, 'utf8') : '';
check('client.js 存在', clientSource !== '');
check('是经典脚本而非 ESM（无顶层 import/export）', !/^\s*(import|export)\s/m.test(clientSource));
check('调用 window.__ModuleLoader__.load', clientSource.includes('__ModuleLoader__.load'));
const required = [...clientSource.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]);
const foreign = required.filter((name) => !SEED_MODULES.has(name));
check('require 的都是种子表裸名', foreign.length === 0, foreign.join(', '));
check('注册了 plugins.bundle.config 槽位（组合包必须用它，plugins.item 只属于官方插件）', clientSource.includes('plugins.bundle.config'));
check('槽位 key 就是本包名', /name:\s*["']plugins\.bundle\.config["'][\s\S]{0,200}?key:\s*PKG/.test(clientSource) || clientSource.includes(`key: "${PACKAGE_NAME}"`));
check('不再注册 plugins.item / settings.section', !clientSource.includes('"plugins.item"') && !clientSource.includes('"settings.section"'));

section('组合后的行树（DSH 自己的加载器）');
let composed;
try {
  const boot = await import(
    `file:///${path.join(anchor, '@deepseek-ai/dsh-app-boot/lib/index.js').replaceAll('\\', '/').replaceAll(' ', '%20')}`
  );
  const loaded = boot.loadProfileDirectory('dsh', profileDir, anchor);
  process.stdout.write(`  层：${loaded.layers.map((layer) => `${layer.packageName}(${layer.patches.length})`).join(', ')}\n`);
  composed = boot.composeEntries([...loaded.layers.map((layer) => layer.patches), loaded.patches]);
  check('profile 组合成功', Array.isArray(composed));
} catch (error) {
  check('profile 组合成功', false, error?.message ?? String(error));
}

if (Array.isArray(composed)) {
  const rows = [];
  const flatten = (list, depth) => {
    for (const row of list) {
      rows.push({ depth, id: row.id, name: row.name, disabled: row.disabled, config: row.config });
      if (Array.isArray(row.group)) flatten(row.group, depth + 1);
    }
  };
  flatten(composed, 0);

  process.stdout.write(`  共 ${rows.length} 行，最大嵌套 ${Math.max(0, ...rows.map((row) => row.depth))}\n`);
  const own = rows.filter((row) => row.id === PACKAGE_NAME);
  check('本插件的行出现在树里', own.length === 1, `匹配 ${own.length} 行`);
  if (own.length === 1) {
    process.stdout.write(`      ${JSON.stringify(own[0]).slice(0, 300)}\n`);
    check('行名指向本包', own[0].name === PACKAGE_NAME || own[0].name === undefined, String(own[0].name));
    const config = own[0].config ?? {};
    check('行 config 带上了 patch 里的值', config.refName === 'GITHUB_TOKEN', JSON.stringify(config).slice(0, 160));
  }
  const duplicateIds = [...rows.reduce((map, row) => map.set(row.id, (map.get(row.id) ?? 0) + 1), new Map())].filter(
    ([, count]) => count > 1,
  );
  check('全树没有重复 id', duplicateIds.length === 0, duplicateIds.map(([id]) => id).join(', '));

  const names = rows.map((row) => String(row.name));
  const lowerNames = names.map((name) => name.toLowerCase());
  for (const service of REQUIRED_HOST_SERVICES) {
    const hit = lowerNames.find((name) => name.includes(service.toLowerCase()));
    check(`宿主服务行存在：${service}`, hit !== undefined, hit ?? '（服务由哪个包提供决定行名）');
  }
  check(
    '既有 GitHub 插件行仍在（不冲突）',
    rows.some((row) => row.name === '@perrylink/dsh-github'),
  );
}

process.stdout.write(`\n${failures === 0 ? '全部通过 ✔' : `${failures} 项未通过 ✘`}\n`);
process.exit(failures === 0 ? 0 : 1);
