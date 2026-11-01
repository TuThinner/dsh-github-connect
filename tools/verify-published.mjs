/**
 * 「发布出去的仓库能不能独立成立」的验证。
 *
 * 光看推送时 sha 对得上，只能说明**当时的字节**传对了；这个脚本进一步把仓库**从 GitHub
 * 下载回来**，在一个与工作区无关的目录里：
 *   1. 跑完整离线测试（证明发布内容自洽、不缺文件）；
 *   2. 跑隐私检查（证明**GitHub 上那份**没有个人 / 环境 / 机密信息，而不是只检查了本地）；
 *   3. 往一个临时 profile 装一遍再卸一遍（证明安装器在陌生目录里也能用、且能干净回滚）。
 *
 * 用法：
 *   node tools/verify-published.mjs --repo dsh-github-connect            # 私有仓库，需令牌
 *   node tools/verify-published.mjs --owner <user> --repo <name> --branch main
 *   node tools/verify-published.mjs --forbid <正则> [--forbid …]          # 传给隐私检查
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT } from './publish-set.mjs';

const args = process.argv.slice(2);
const argOf = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
const valuesOf = (key) => {
  const out = [];
  for (let index = 0; index < args.length; index += 1) if (args[index] === key) out.push(args[index + 1]);
  return out;
};

const REPO = argOf('--repo') ?? 'dsh-github-connect';
const BRANCH = argOf('--branch') ?? 'main';
const refName = argOf('--ref') ?? 'GITHUB_TOKEN';
const WORK = join(ROOT, '.pack-check', 'published');

const failures = [];
const ok = (label, detail = '') => console.log(`  PASS ${label}${detail === '' ? '' : ` — ${detail}`}`);
const bad = (label, detail = '') => {
  console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
  failures.push(label);
};
const expect = (condition, label, detail) => (condition ? ok(label, detail) : bad(label, detail));

function resolveToken() {
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  const home = process.env.DSH_HOME;
  if (home === undefined) throw new Error('需要 GITHUB_TOKEN 环境变量，或 DSH_HOME 以便读凭据库。');
  const token = new RegExp(`^\\s{2}${refName}:\\s*(\\S+)\\s*$`, 'm').exec(readFileSync(join(home, '.credentials.yaml'), 'utf8'))?.[1];
  if (token === undefined) throw new Error(`凭据库里没有 ${refName}。`);
  return token;
}

const token = resolveToken();
const owner = argOf('--owner') ?? (await (await fetch('https://api.github.com/user', { headers: { authorization: `Bearer ${token}` } })).json()).login;
console.log(`仓库：${owner}/${REPO}@${BRANCH}\n`);

// ---------------------------------------------------------------- 1. 下载
console.log('== 1. 从 GitHub 下载归档 ==');
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const archive = join(WORK, 'repo.tgz');
const response = await fetch(`https://api.github.com/repos/${owner}/${REPO}/tarball/${BRANCH}`, {
  headers: { authorization: `Bearer ${token}`, 'user-agent': 'dsh-github-connect-verify' },
  redirect: 'follow',
});
expect(response.ok, '下载归档成功', `HTTP ${response.status}`);
if (!response.ok) process.exit(1);
writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
console.log(`  ${(readFileSync(archive).length / 1024).toFixed(1)} KB`);

const extractDir = join(WORK, 'extract');
mkdirSync(extractDir, { recursive: true });
const untar = spawnSync('tar', ['-xzf', archive, '-C', extractDir], { stdio: 'inherit' });
expect(untar.status === 0, '解包成功', `tar exit=${untar.status}`);
const roots = readdirSync(extractDir);
const root = join(extractDir, roots[0]);
expect(roots.length === 1, '解包出唯一的顶层目录', roots.join(', '));

const NODE = process.execPath;
const run = (label, argv, cwd) => {
  const result = spawnSync(NODE, argv, { cwd, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: '' } });
  expect(result.status === 0, label, `exit=${result.status}`);
  return result.status === 0;
};

// ---------------------------------------------------------------- 2. 测试
console.log('\n== 2. 在独立目录里跑完整离线测试 ==');
const testFiles = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.test.mjs')).map((name) => join('test', name));
console.log(`  测试文件：${testFiles.map((file) => file.replace('test/', '')).join(', ')}`);
run(`发布的测试全部通过（${testFiles.length} 个文件）`, ['--test', '--test-isolation=none', ...testFiles], root);

// ---------------------------------------------------------------- 3. 隐私
console.log('\n== 3. 对 GitHub 上那份做隐私检查 ==');
const privacyArgs = [join('tools', 'check-privacy.mjs')];
for (const source of valuesOf('--forbid')) privacyArgs.push('--forbid', source);
run('GitHub 上的内容没有个人 / 环境 / 机密信息', privacyArgs, root);

// ---------------------------------------------------------------- 4. 装一遍再卸一遍
console.log('\n== 4. 往临时 profile 装一遍再卸一遍 ==');
const profile = join(WORK, 'profile');
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'package.json'), `${JSON.stringify({ name: 'temp-profile', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2)}\n`, 'utf8');
run('install.mjs 装到陌生 profile 成功', [join('install.mjs'), '--profile', profile], root);
const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
expect(manifest.dependencies?.['dsh-github-connect'] !== undefined, '依赖登记进去了', manifest.dependencies?.['dsh-github-connect']);
expect((manifest.dsh?.profile?.bundles ?? []).includes('dsh-github-connect'), 'bundle 登记进去了');
const installed = join(profile, 'local-plugins', 'dsh-github-connect');
expect(existsSync(join(installed, 'lib', 'client.js')), '负载复制完整（lib/client.js 在位）');
expect(existsSync(join(profile, 'node_modules', 'dsh-github-connect')), 'node_modules 联接建好了');
run('install.mjs --uninstall 干净卸载', [join('install.mjs'), '--uninstall', '--profile', profile], root);
const after = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
expect(!(after.dsh?.profile?.bundles ?? []).includes('dsh-github-connect'), 'bundle 登记已撤销');
expect(!existsSync(installed), '负载已删除');

console.log(`\n发布验证：${failures.length === 0 ? '全部通过 ✔' : `${failures.length} 项失败 ✘`}`);
console.log(`（下载与解包留在 ${WORK}，可自行查看）`);
process.exit(failures.length === 0 ? 0 : 1);
