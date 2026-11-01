/**
 * 把插件发布到 GitHub 仓库，并**证明推上去的东西和本机完全一致**。
 *
 * 为什么不用 `git`：
 *   1. 这台机器上未必有 git，而 Node 一定有；
 *   2. 用 Git Data API（blob → tree → commit → ref）可以做到「一次提交、全部文件」，
 *      不产生 25 个「Add file」提交；
 *   3. 全程不需要把令牌写到磁盘或 git 配置里 —— 令牌只在内存里过一遍 HTTP 头。
 *
 * 安全约定（照抄插件的规矩）：
 *   - 令牌来源按顺序取：`--token-env <名>` 指定的环境变量 → `GITHUB_TOKEN` 环境变量 →
 *     `<DSH_HOME>\.credentials.yaml` 的 `refs.<ref>`（默认 ref 名 GITHUB_TOKEN）。
 *     任何一种都不会被打印；出错信息里也做了遮蔽。
 *   - 推送前**强制**跑 tools/check-privacy.mjs：不干净就直接停，不推。
 *   - 推送后逐文件比对：GitHub 返回的 blob sha == 本地按 git 规则算出的 sha（字节级一致）。
 *
 * 用法：
 *   node tools/publish.mjs --dry-run                      # 只打印要推什么、算 sha，不动网络仓库
 *   node tools/publish.mjs                                # 建私仓（默认）并推送
 *   node tools/publish.mjs --repo my-name --public        # 指定仓库名 / 公开
 *   node tools/publish.mjs --owner someone --forbid Ti... # 换 owner / 追加隐私禁止项
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, collect, read } from './publish-set.mjs';

const API = 'https://api.github.com';
const args = process.argv.slice(2);
const argOf = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
const valuesOf = (key) => {
  const out = [];
  for (let index = 0; index < args.length; index += 1) if (args[index] === key) out.push(args[index + 1]);
  return out;
};

const REPO = argOf('--repo') ?? 'dsh-github-connect';
const OWNER = argOf('--owner');
const PRIVATE = !args.includes('--public');
const BRANCH = argOf('--branch') ?? 'main';
const DRY_RUN = args.includes('--dry-run');
const MESSAGE = argOf('--message') ?? 'dsh-github-connect: 首次发布';
const refName = argOf('--ref') ?? 'GITHUB_TOKEN';

// ---------------------------------------------------------------- 令牌（绝不打印）
function resolveToken() {
  const envName = argOf('--token-env');
  const fromEnv = (envName === undefined ? undefined : process.env[envName]) ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return { token: fromEnv, source: envName ?? 'GITHUB_TOKEN 环境变量' };

  const home = process.env.DSH_HOME;
  if (home === undefined) {
    throw new Error('拿不到令牌：既没有 GITHUB_TOKEN 环境变量，也没有 DSH_HOME 可用来读凭据库。');
  }
  const text = readFileSync(join(home, '.credentials.yaml'), 'utf8');
  const token = new RegExp(`^\\s{2}${refName}:\\s*(\\S+)\\s*$`, 'm').exec(text)?.[1];
  if (token === undefined) throw new Error(`凭据库里没有 ${refName}（位置：<DSH_HOME>\\.credentials.yaml）。`);
  return { token, source: `<DSH_HOME>\\.credentials.yaml 的 ${refName}` };
}

const mask = (value) => `${String(value).slice(0, 4)}…（${String(value).length} 字符）`;

// ---------------------------------------------------------------- 发布前：隐私检查
console.log('== 1. 隐私 / 机密检查（不干净就不推）==');
const privacyArgs = [join(ROOT, 'tools', 'check-privacy.mjs')];
for (const source of valuesOf('--forbid')) privacyArgs.push('--forbid', source);
for (const literal of valuesOf('--allow')) privacyArgs.push('--allow', literal);
const privacy = spawnSync(process.execPath, privacyArgs, { stdio: 'inherit', cwd: ROOT });
if (privacy.status !== 0) {
  console.error('\n隐私检查没通过，已停止发布。');
  process.exit(1);
}

// ---------------------------------------------------------------- 发布集合
console.log('\n== 2. 发布集合 ==');
const set = collect();
if (set.missing.length > 0) console.log(`  缺失（可选，跳过）：${set.missing.join(', ')}`);
const files = set.files.map((path) => ({ path, content: read(path) }));
console.log(`  共 ${files.length} 个文件，${(files.reduce((sum, file) => sum + file.content.length, 0) / 1024).toFixed(1)} KB`);
for (const file of files) console.log(`    ${file.path}  ${file.content.length} 字节`);
if (set.skipped.length > 0) console.log(`  刻意排除：${set.skipped.join(', ')}`);

/** git 的对象哈希：sha1("blob <字节数>\0" + 内容)，用来和 GitHub 的 blob sha 对账。 */
const gitBlobSha = (content) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

if (DRY_RUN) {
  console.log('\n--dry-run：不联网、不建仓库。本地 git blob sha：');
  for (const file of files) console.log(`    ${gitBlobSha(file.content).slice(0, 12)}  ${file.path}`);
  process.exit(0);
}

// ---------------------------------------------------------------- 网络
const { token, source } = resolveToken();
console.log(`\n== 3. 令牌来源：${source}（${mask(token)}，不会出现在任何输出里）==`);

async function api(path, { method = 'GET', body, okStatuses = [200, 201] } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-github-connect-publish',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!okStatuses.includes(response.status)) {
    const detail = json?.message ?? text.slice(0, 200);
    throw new Error(`${method} ${path} → HTTP ${response.status}：${detail}`);
  }
  return { status: response.status, json, scopes: response.headers.get('x-oauth-scopes') };
}

const me = await api('/user');
const owner = OWNER ?? me.json.login;
console.log(`  身份：${owner}（令牌权限：${me.scopes ?? '(未返回)'}）`);

// 仓库：不存在就建，已存在就继续（幂等，可反复发布）。
let repoInfo;
try {
  repoInfo = await api(`/repos/${owner}/${REPO}`);
  console.log(`  仓库已存在：${repoInfo.json.html_url}（${repoInfo.json.private ? '私有' : '公开'}）`);
} catch (error) {
  if (!String(error.message).includes('404')) throw error;
  repoInfo = await api('/user/repos', {
    method: 'POST',
    body: {
      name: REPO,
      private: PRIVATE,
      description: 'DSH 插件：在插件页一键完成 GitHub 浏览器授权（OAuth 设备流 / 本地回调），令牌写入 DSH 凭据库并显示连接状态。',
      has_issues: true,
      has_wiki: false,
      auto_init: false,
    },
  });
  console.log(`  已创建仓库：${repoInfo.json.html_url}（${repoInfo.json.private ? '私有' : '公开'}）`);
}

// 一次提交：blob → tree → commit → ref
console.log('\n== 4. 上传（一次提交）==');

/** 分支当前的头；仓库为空时是 undefined。 */
async function headSha() {
  try {
    const ref = await api(`/repos/${owner}/${REPO}/git/ref/heads/${BRANCH}`);
    return ref.json.object.sha;
  } catch {
    return undefined;
  }
}

let parent = await headSha();
if (parent === undefined) {
  // 空仓库上直接调 Git Data API 会吃 409（Git Repository is empty）：
  // 必须先用 Contents API 落一个文件，把分支和首个提交创建出来。
  const seed = files.find((file) => file.path === '.gitignore') ?? files[0];
  const created = await api(`/repos/${owner}/${REPO}/contents/${encodeURIComponent(seed.path)}`, {
    method: 'PUT',
    body: { message: 'chore: 初始化仓库', content: seed.content.toString('base64') },
  });
  parent = created.json.commit.sha;
  console.log(`  空仓库：先用 ${seed.path} 落一个初始化提交 ${parent.slice(0, 12)}`);
} else {
  console.log(`  在现有历史上追加（父提交 ${parent.slice(0, 12)}）`);
}

const blobs = [];
for (const file of files) {
  const created = await api(`/repos/${owner}/${REPO}/git/blobs`, {
    method: 'POST',
    body: { content: file.content.toString('base64'), encoding: 'base64' },
  });
  blobs.push({ path: file.path, sha: created.json.sha, local: gitBlobSha(file.content) });
}
console.log(`  上传了 ${blobs.length} 个 blob`);

const tree = await api(`/repos/${owner}/${REPO}/git/trees`, {
  method: 'POST',
  body: {
    tree: blobs.map((blob) => ({ path: blob.path, mode: '100644', type: 'blob', sha: blob.sha })),
  },
});
const commit = await api(`/repos/${owner}/${REPO}/git/commits`, {
  method: 'POST',
  body: { message: MESSAGE, tree: tree.json.sha, parents: [parent] },
});

// 分支：已有就快进，没有就创建（首次发布时仓库是空的）。
const refPath = `/repos/${owner}/${REPO}/git/refs/heads/${BRANCH}`;
let refStatus = 'created';
try {
  await api(refPath, { method: 'PATCH', body: { sha: commit.json.sha, force: true } });
  refStatus = 'updated';
} catch (error) {
  if (!String(error.message).includes('404') && !String(error.message).includes('422')) throw error;
  await api(`/repos/${owner}/${REPO}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${BRANCH}`, sha: commit.json.sha } });
}
const repo = await api(`/repos/${owner}/${REPO}`, {
  method: 'PATCH',
  body: { default_branch: BRANCH },
});
console.log(`  ${BRANCH} 分支 ${refStatus} → ${commit.json.sha.slice(0, 12)}`);

// ---------------------------------------------------------------- 对账：推上去的和本地是否逐字节一致
console.log('\n== 5. 对账（GitHub 上的 blob sha vs 本地）==');
const remote = await api(`/repos/${owner}/${REPO}/git/trees/${commit.json.sha}?recursive=1`);
const remoteFiles = new Map(
  (remote.json.tree ?? []).filter((entry) => entry.type === 'blob').map((entry) => [entry.path, entry.sha]),
);
let mismatched = 0;
let absent = 0;
for (const blob of blobs) {
  const sha = remoteFiles.get(blob.path);
  if (sha === undefined) {
    absent += 1;
    console.log(`  缺失 ${blob.path}`);
  } else if (sha !== blob.local) {
    mismatched += 1;
    console.log(`  不一致 ${blob.path}：远端 ${sha.slice(0, 12)} vs 本地 ${blob.local.slice(0, 12)}`);
  }
}
const extra = [...remoteFiles.keys()].filter((path) => !blobs.some((blob) => blob.path === path));
console.log(`  远端 blob 数：${remoteFiles.size}；本地发送：${blobs.length}；缺失 ${absent}；不一致 ${mismatched}；多余 ${extra.length}`);
if (extra.length > 0) console.log(`  多余文件：${extra.join(', ')}`);

console.log('\n== 结果 ==');
console.log(`  仓库：${repo.json.html_url}（${repo.json.private ? '私有' : '公开'}）`);
console.log(`  提交：${commit.json.sha}`);
console.log(`  分支：${BRANCH}`);
console.log(`  一致：${absent === 0 && mismatched === 0 ? '是 ✔（逐文件字节级一致）' : '否 ✘'}`);
if (absent !== 0 || mismatched !== 0) process.exit(1);
