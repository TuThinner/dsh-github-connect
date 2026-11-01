/**
 * 走一遍真实的「卸载 → 回滚校验 → 重装 → 一致性校验」。
 *
 * 为什么需要：安装器是唯一会写 profile 的东西，而 profile 是客户端的命脉。
 * 「装完能跑」已经在 verify-installed.mjs 里覆盖了，但**卸载能不能干净回滚**没人验过。
 * 这个脚本没验过就不敢说安装/卸载/回滚这条线是完整的。
 *
 * 断言链：
 *   1. 卸载前：依赖 + bundle 都在；
 *   2. 卸载后：依赖与 bundle 都没了、local-plugins 副本与 node_modules 联接都没了，
 *      且 profile manifest 与**最早那次安装前的备份**逐字节一致（这会同时抓住
 *      「卸载时把别的插件也删了」这类事故）；
 *   3. 重装后：依赖 + bundle 都回来了，副本与源码逐文件哈希一致，verify-installed 通过。
 *
 * 用法（会写 profile，需要放宽写权限）：
 *   node tools/verify-install-cycle.mjs
 *   node tools/verify-install-cycle.mjs --profile "<profile 目录>" --keep-uninstalled
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)); // tools/ 的上一级
const NODE = process.execPath;
const NAME = 'dsh-github-connect';

const args = process.argv.slice(2);
const flag = (key, fallback) => {
  const index = args.indexOf(key);
  return index === -1 ? fallback : args[index + 1];
};
const PROFILE = flag('--profile', process.env.DSH_HOME === undefined ? undefined : join(process.env.DSH_HOME, 'profiles', 'desktop'));
if (PROFILE === undefined) {
  console.log('需要 --profile "<profile 目录>"，或先设好 DSH_HOME（默认取 <DSH_HOME>\\profiles\\desktop）。');
  process.exit(2);
}
const KEEP_UNINSTALLED = args.includes('--keep-uninstalled');

const failures = [];
const ok = (label, detail = '') => console.log(`  PASS ${label}${detail === '' ? '' : ` — ${detail}`}`);
const bad = (label, detail = '') => {
  console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
  failures.push(label);
};
const expect = (condition, label, detail) => (condition ? ok(label, detail) : bad(label, detail));

const manifestPath = join(PROFILE, 'package.json');
const readManifest = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
const deps = (manifest) => Object.keys(manifest.dependencies ?? {});
const bundles = (manifest) => manifest.dsh?.profile?.bundles ?? [];
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** 递归列出 payload 里应当存在的文件（与 install.mjs 的排除规则保持一致）。 */
function payloadFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'backup', 'test', 'tools', 'research', '.pack-check'].includes(entry.name)) continue;
    if (entry.isFile() && (/\.tgz$/i.test(entry.name) || /\.out\.txt$/i.test(entry.name) || entry.name === 'pnpm-lock.yaml')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...payloadFiles(full, base));
    else if (statSync(full).isFile()) out.push(relative(base, full));
  }
  return out.sort();
}

console.log(`插件   : ${ROOT}\nprofile: ${PROFILE}\n`);

// ---------------------------------------------------------------- 1. 卸载前状态
console.log('== 1. 卸载前 ==');
const before = readManifest();
expect(deps(before).includes(NAME), '依赖已登记', `${NAME} in dependencies`);
expect(bundles(before).includes(NAME), 'bundle 已登记');
const installedDir = join(PROFILE, 'local-plugins', NAME);
const linkDir = join(PROFILE, 'node_modules', NAME);
expect(existsSync(installedDir), 'local-plugins 副本存在');
expect(existsSync(linkDir), 'node_modules 联接存在');
if (failures.length > 0) {
  console.log('\n前置状态不对，先停下（避免把 profile 搞得更糟）。');
  process.exit(1);
}

/** 最早的备份 = 插件安装前的原始 manifest。 */
const backupDir = join(ROOT, 'backup');
const backups = existsSync(backupDir)
  ? readdirSync(backupDir).filter((file) => file.startsWith('package.json.')).sort()
  : [];
if (backups.length === 0) bad('找到安装前的 manifest 备份', 'backup/ 里没有 package.json.*');
const original = backups.length > 0 ? readFileSync(join(backupDir, backups[0]), 'utf8') : undefined;

// ---------------------------------------------------------------- 2. 卸载
console.log('\n== 2. 卸载 ==');
const uninstall = spawnSync(NODE, [join(ROOT, 'install.mjs'), '--uninstall', '--profile', PROFILE], { stdio: 'inherit' });
expect(uninstall.status === 0, 'install.mjs --uninstall 退出码为 0', String(uninstall.status));

const afterUninstall = readManifest();
expect(!deps(afterUninstall).includes(NAME), '依赖已移除');
expect(!bundles(afterUninstall).includes(NAME), 'bundle 已移除');
expect(!existsSync(installedDir), 'local-plugins 副本已删除');
expect(!existsSync(linkDir), 'node_modules 联接已删除');
if (original !== undefined) {
  const same = JSON.stringify(afterUninstall) === JSON.stringify(JSON.parse(original));
  expect(same, 'profile manifest 回到安装前的样子（没有误删别的插件）', `${deps(afterUninstall).length} 个依赖`);
  if (!same) {
    for (const key of new Set([...deps(before), ...deps(afterUninstall)])) {
      if (before.dependencies?.[key] !== afterUninstall.dependencies?.[key]) {
        console.log(`        依赖 ${key}: 前 ${before.dependencies?.[key] ?? '(无)'} → 后 ${afterUninstall.dependencies?.[key] ?? '(无)'}`);
      }
    }
  }
}

if (KEEP_UNINSTALLED) {
  console.log(`\n--keep-uninstalled：停在卸载状态，共 ${failures.length} 项失败。`);
  process.exit(failures.length === 0 ? 0 : 1);
}

// ---------------------------------------------------------------- 3. 重装
console.log('\n== 3. 重装 ==');
const reinstall = spawnSync(NODE, [join(ROOT, 'install.mjs'), '--profile', PROFILE], { stdio: 'inherit' });
expect(reinstall.status === 0, 'install.mjs 退出码为 0', String(reinstall.status));

const after = readManifest();
expect(deps(after).includes(NAME), '依赖回来了', after.dependencies?.[NAME]);
expect(bundles(after).includes(NAME), 'bundle 回来了');
expect(existsSync(installedDir) && existsSync(linkDir), '副本与联接都回来了');

// 副本必须与源码逐文件一致（复制漏文件 / 装了半截，这里会直接暴露）。
const files = payloadFiles(ROOT);
let mismatched = 0;
const missing = [];
for (const file of files) {
  const source = join(ROOT, file);
  const target = join(installedDir, file);
  if (!existsSync(target)) {
    missing.push(file);
    continue;
  }
  if (sha(source) !== sha(target)) mismatched += 1;
}
expect(missing.length === 0, `副本文件齐全（${files.length} 个）`, missing.length > 0 ? `缺 ${missing.join(', ')}` : '');
expect(mismatched === 0, '副本与源码逐文件哈希一致', mismatched > 0 ? `${mismatched} 个不同` : '');

console.log('\n== 4. 组合校验（verify-installed.mjs）==');
const verify = spawnSync(NODE, [join(ROOT, 'tools', 'verify-installed.mjs'), '--profile', PROFILE], { stdio: 'inherit' });
expect(verify.status === 0, 'verify-installed.mjs 通过', String(verify.status));

// ---------------------------------------------------------------- 5. 重复安装要幂等
// 这条很要紧：bundles 是**追加**语义，重复安装如果没去重，插件会被组合两次
// （两行同名插件、两套端点、两张卡片），而「装两遍」是用户很容易做出的动作。
console.log('\n== 5. 重复安装（幂等）==');
const again = spawnSync(NODE, [join(ROOT, 'install.mjs'), '--profile', PROFILE], { stdio: 'inherit' });
expect(again.status === 0, '第二次 install.mjs 退出码为 0', String(again.status));
const twice = readManifest();
const occurrences = bundles(twice).filter((entry) => entry === NAME).length;
expect(occurrences === 1, 'bundle 只登记一次', `出现 ${occurrences} 次`);
expect(deps(twice).length === deps(after).length, '依赖数量没变', `${deps(twice).length} == ${deps(after).length}`);
expect(
  JSON.stringify(twice) === JSON.stringify(after),
  '重复安装后 manifest 与第一次安装结果完全一致',
);

// ---------------------------------------------------------------- 6. --dry-run 不许落地
console.log('\n== 6. --dry-run 不写任何东西 ==');
const beforeDry = sha(manifestPath);
const dry = spawnSync(NODE, [join(ROOT, 'install.mjs'), '--dry-run', '--profile', PROFILE], { stdio: 'inherit' });
expect(dry.status === 0, 'install.mjs --dry-run 退出码为 0', String(dry.status));
expect(sha(manifestPath) === beforeDry, 'dry-run 之后 manifest 字节不变');

console.log(`\n安装/卸载/回滚：${failures.length === 0 ? '全部通过 ✔' : `${failures.length} 项失败 ✘`}`);
process.exit(failures.length === 0 ? 0 : 1);
