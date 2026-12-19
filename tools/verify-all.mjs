/**
 * 一条命令跑完全部验证：离线测试 → 安装足迹/组合 → 真宿主端点（PHASE D）。
 *
 * 给「复用这个插件的人」和「接手复核的人」用：不用记四条命令、不用记
 * `--test-isolation=none` 这种本机特有参数。
 *
 * 用法：
 *   node tools/verify-all.mjs                 # 全部（含真网络：会向 github.com 申请一次设备码并立刻取消）
 *   node tools/verify-all.mjs --offline       # 跳过真宿主那一步，只跑离线测试
 *   node tools/verify-all.mjs --profile "<dir>"
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE = process.execPath;
const args = process.argv.slice(2);
const OFFLINE = args.includes('--offline');
const profileIndex = args.indexOf('--profile');
const PROFILE = profileIndex === -1 ? undefined : args[profileIndex + 1];

const TESTS = ['apply', 'client', 'config', 'connection', 'e2e', 'log', 'oauth', 'opener', 'routes']
  .map((name) => join(ROOT, 'test', `${name}.test.mjs`))
  .filter((path) => existsSync(path));

const steps = [
  {
    title: '离线测试（不联网、不碰 profile）',
    args: ['--test', '--test-isolation=none', ...TESTS],
  },
  {
    title: '安装足迹与组合（profile 组合成的行树）',
    args: [join(ROOT, 'tools', 'verify-installed.mjs'), ...(PROFILE === undefined ? [] : ['--profile', PROFILE])],
  },
  ...(OFFLINE
    ? []
    : [
        {
          title: '真宿主端到端（纯 Node 复刻启动 + 直接打插件端点，含真网络）',
          args: [join(ROOT, 'tools', 'boot-probe.mjs')],
          cwd: join(ROOT, 'tools'),
        },
      ]),
];

const results = [];
for (const step of steps) {
  console.log(`\n${'='.repeat(78)}\n== ${step.title}\n${'='.repeat(78)}`);
  const started = Date.now();
  const run = spawnSync(NODE, step.args, { stdio: 'inherit', cwd: step.cwd ?? ROOT, env: { ...process.env, NODE_OPTIONS: '' } });
  results.push({ title: step.title, status: run.status, seconds: Math.round((Date.now() - started) / 1000) });
}

console.log(`\n${'='.repeat(78)}\n== 汇总\n${'='.repeat(78)}`);
for (const result of results) {
  console.log(`  ${result.status === 0 ? 'PASS' : 'FAIL'} ${result.title}（${result.seconds}s）`);
}
const failed = results.filter((result) => result.status !== 0);
console.log(`\n${failed.length === 0 ? '全部通过 ✔' : `${failed.length} 步失败 ✘`}`);
process.exit(failed.length === 0 ? 0 : 1);
