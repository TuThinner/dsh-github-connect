/**
 * dsh-github-connect 安装器 / 卸载器（可在任意 DSH 客户端上复用）。
 *
 * 它做的是「本地 bundle 插件」的安装，全程不联网、不调用 pnpm：
 *   1. 把插件负载复制到 <profile>/local-plugins/dsh-github-connect；
 *   2. 在 <profile>/package.json 里登记依赖（file:local-plugins/...）并把包名追加进
 *      dsh.profile.bundles（bundle 的 cordis.patch.yml 会插入插件行）；
 *   3. 在 <profile>/node_modules 下建一个目录联接，指向 local-plugins 里的副本
 *      （pnpm 的后续安装会因为 manifest 里已声明 file: 依赖而接管它，不会误删）；
 *   4. 备份原 package.json，并支持 --uninstall 精确回滚。
 *
 * 用法（node 建议用 DSH 自带运行时）：
 *   node install.mjs                          # 安装到本机 desktop profile
 *   node install.mjs --profile <profileDir>   # 装到别的 profile / 别的客户端
 *   node install.mjs --uninstall              # 卸载（还原依赖与 bundle 列表，删除文件）
 *   node install.mjs --dry-run                # 只打印将要做的事
 *
 * 安装/卸载都需要重启客户端才生效：bundle 层在启动时组合。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'dsh-github-connect';
const LOCAL_DIRNAME = 'local-plugins';
const DEFAULT_PROFILE = path.join(
  process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
  'profiles',
  'desktop',
);

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const valueOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
};

const sourceDir = path.resolve(valueOf('--source', path.dirname(fileURLToPath(import.meta.url))));
const profileDir = path.resolve(valueOf('--profile', DEFAULT_PROFILE));
const dryRun = flag('--dry-run');
const uninstall = flag('--uninstall');
const backupDir = path.join(sourceDir, 'backup');

/** 复制插件负载时要排除的开发期目录。 */
const EXCLUDED = new Set(['backup', 'test', 'tools', 'research', 'node_modules', '.git', '.pack-check']);

/**
 * 还要排除的开发期**文件**：打包产物与临时输出。
 * 之前只排除目录，结果 `pnpm pack` 出来的 .tgz 被原样复制进了 profile —— 45KB 的无用文件。
 */
const EXCLUDED_FILE = (name) => /\.tgz$/i.test(name) || /\.out\.txt$/i.test(name) || name === 'pnpm-lock.yaml';

const log = (line = '') => process.stdout.write(`${line}\n`);
const step = (message) => log(`  ${message}`);

function assertInsideProfile(target) {
  const prefix = profileDir.endsWith(path.sep) ? profileDir : `${profileDir}${path.sep}`;
  if (!path.resolve(target).startsWith(prefix)) {
    throw new Error(`拒绝操作 profile 之外的路径：${target}`);
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function copyPayload(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue;
    if (entry.isFile() && EXCLUDED_FILE(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyPayload(source, target);
    else fs.copyFileSync(source, target);
  }
}

function ensureJunction(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath)) fs.rmSync(linkPath, { recursive: true, force: true });
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(targetPath, linkPath, type);
}

function main() {
  const manifestPath = path.join(profileDir, 'package.json');
  const payloadDir = path.join(profileDir, LOCAL_DIRNAME, PACKAGE_NAME);
  const linkPath = path.join(profileDir, 'node_modules', PACKAGE_NAME);

  log(`插件   : ${sourceDir}`);
  log(`profile: ${profileDir}`);
  log(`模式   : ${uninstall ? '卸载' : '安装'}${dryRun ? '（dry run）' : ''}`);
  log('');

  if (!fs.existsSync(manifestPath)) throw new Error(`profile 里没有 package.json：${manifestPath}`);
  assertInsideProfile(payloadDir);
  assertInsideProfile(linkPath);

  const manifest = readJson(manifestPath);
  const bundles = manifest.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) throw new Error('profile manifest 缺少 dsh.profile.bundles');

  if (uninstall) {
    if (!dryRun) {
      fs.mkdirSync(backupDir, { recursive: true });
      writeJson(path.join(backupDir, `package.json.removed-${Date.now()}.json`), manifest);
      delete manifest.dependencies?.[PACKAGE_NAME];
      manifest.dsh.profile.bundles = bundles.filter((entry) => entry !== PACKAGE_NAME);
      writeJson(manifestPath, manifest);
      fs.rmSync(payloadDir, { recursive: true, force: true });
      if (fs.existsSync(linkPath)) fs.rmSync(linkPath, { recursive: true, force: true });
    }
    step(`删除依赖项：${PACKAGE_NAME}`);
    step(`从 dsh.profile.bundles 移除（剩余 ${bundles.filter((e) => e !== PACKAGE_NAME).length} 项）`);
    step(`删除 ${payloadDir}`);
    step(`删除 ${linkPath}`);
    log('');
    log('已卸载。重启客户端后生效。');
    return;
  }

  if (dryRun) {
    step(`复制负载 → ${payloadDir}`);
    step(`package.json：dependencies.${PACKAGE_NAME} = file:${LOCAL_DIRNAME}/${PACKAGE_NAME}`);
    step(`package.json：dsh.profile.bundles 追加 ${PACKAGE_NAME}`);
    step(`建目录联接：${linkPath} → ${payloadDir}`);
    log('');
    log('dry run 结束，未改动任何文件。');
    return;
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(manifestPath, path.join(backupDir, `package.json.${stamp}`));
  step(`备份 profile manifest → ${path.join(backupDir, `package.json.${stamp}`)}`);

  copyPayload(sourceDir, payloadDir);
  step(`复制负载 → ${payloadDir}`);

  manifest.dependencies ??= {};
  manifest.dependencies[PACKAGE_NAME] = `file:${LOCAL_DIRNAME}/${PACKAGE_NAME}`;
  if (!manifest.dsh.profile.bundles.includes(PACKAGE_NAME)) {
    manifest.dsh.profile.bundles.push(PACKAGE_NAME);
  }
  writeJson(manifestPath, manifest);
  step(`登记依赖与 bundle（bundles = ${manifest.dsh.profile.bundles.join(', ')}）`);

  ensureJunction(linkPath, payloadDir);
  step(`建目录联接 → ${linkPath}`);

  const installedManifest = readJson(path.join(linkPath, 'package.json'));
  const patch = installedManifest.dsh?.bundle?.patch;
  if (patch === undefined) throw new Error('安装后的包没声明 dsh.bundle.patch，bundle 不会生效');
  step(`校验：${installedManifest.name}@${installedManifest.version}，bundle patch = ${patch}`);
  step(`校验：client 半边注入 = ${(installedManifest.dsh?.client?.inject ?? []).join(', ')}`);

  log('');
  log('安装完成。重启 DSH 客户端后，插件页会出现「GitHub 连接」卡片。');
}

main();
