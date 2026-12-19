/**
 * 重启后的「一键复核」：回答用户那三个问题——页面有没有正常打开、最后有没有连上、报的什么错。
 *
 * 用法：
 *   node tools\check-after-restart.mjs                 # 默认连 http://127.0.0.1:1852，会真的打开浏览器
 *   node tools\check-after-restart.mjs --no-open       # 只做静态复核，不打开浏览器
 *   node tools\check-after-restart.mjs --wait 300      # 等授权的最长秒数（默认 300）
 *   node tools\check-after-restart.mjs --base http://127.0.0.1:18979
 *
 * 它做的事与卡片点一次「连接 GitHub」完全一致（同一组端点）：
 *   /selfcheck  → 确认宿主已经加载 0.2.0（不是旧版）
 *   /arm        → 预取设备码
 *   /open       → 让宿主用系统默认浏览器打开授权页（可 --no-open 跳过）
 *   /claim      → 认领预取码，开始等授权
 *   /peek       → 轮询状态，直到连上 / 过期 / 超时
 *   /log        → 打印这次尝试的每一步
 *
 * 退出码：0 = 已连接；2 = 宿主版本不对（需要重启）；1 = 其他失败。
 * 令牌永远不会出现在输出里（本脚本也拿不到它）。
 */
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const BASE = option('--base', 'http://127.0.0.1:1852').replace(/\/$/, '');
const OPEN = !args.includes('--no-open');
const WAIT = Math.max(10, Math.min(Number(option('--wait', 300)) || 300, 900));
const HEADER = { 'x-dsh-github-connect': '1' };
const MIN_VERSION = [0, 1, 2];

const say = (line = '') => console.log(line);
const clock = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

async function call(path, method = 'GET', body) {
  const response = await fetch(`${BASE}/dsh-github-connect${path}`, {
    method,
    headers: body === undefined ? HEADER : { ...HEADER, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    /* 非 JSON 也照样把状态码报出来 */
  }
  return { status: response.status, payload };
}

const versionAtLeast = (text) => {
  const parts = String(text)
    .split(/[.+-]/)
    .slice(0, 3)
    .map((value) => Number.parseInt(value, 10));
  for (let index = 0; index < MIN_VERSION.length; index += 1) {
    if ((parts[index] ?? 0) > MIN_VERSION[index]) return true;
    if ((parts[index] ?? 0) < MIN_VERSION[index]) return false;
  }
  return true;
};

say(`=== GitHub 连接 · 重启后复核 · ${clock()} ===`);
say(`目标：${BASE}`);

// 1) 宿主版本：这一步回答「要不要重启」。
const self = await call('/selfcheck');
if (self.status !== 200) {
  say(`[✖] /selfcheck HTTP ${self.status}：端点没挂上，宿主可能还是更旧的版本。`);
  process.exit(2);
}
const version = self.payload?.self?.plugin?.version ?? '?';
const features = self.payload?.self?.plugin?.features ?? [];
say(`[i] 宿主里的插件版本：${version}`);
say(`[i] 能力位：${features.join(', ') || '(无)'}`);
if (!versionAtLeast(version) || !features.includes('host-open') || !features.includes('connect-log')) {
  say('[✖] 宿主还是旧版本：先重启 DSH（侧栏重启按钮 / 退出重开），再跑一次本命令。');
  process.exit(2);
}
say('[✔] 宿主版本与能力位都到位（/arm、/open、/log 可用）');

const status = await call('/status');
say(`[i] 当前状态：${status.payload?.status?.connected === true ? `已连接（${status.payload.status.login ?? '?'}）` : '未连接'}`);

if (status.payload?.status?.connected === true) {
  say('[✔] 已经连上了，不需要再授权。');
  await printLog();
  process.exit(0);
}

// 2) 预取设备码（卡片打开时做的同一件事）。
const arm = await call('/arm', 'POST', {});
if (arm.payload?.ok !== true || arm.payload?.armed === undefined) {
  say(`[✖] /arm 失败：${arm.payload?.error ?? `HTTP ${arm.status}`}`);
  await printLog();
  process.exit(1);
}
const armed = arm.payload.armed;
say(`[✔] 已预取设备码：${armed.userCode}`);
say(`    授权地址：${armed.authorizeUrl}`);

// 3) 让宿主用系统默认浏览器打开（与卡片点「连接 GitHub」一致）。
if (OPEN) {
  const opened = await call('/open', 'POST', { url: armed.authorizeUrl });
  if (opened.payload?.opened === true) {
    say(`[✔] 已交给系统默认浏览器打开（${opened.payload.method ?? '?'}）`);
  } else {
    say(`[✖] 浏览器没打开：${opened.payload?.error ?? `HTTP ${opened.status}`}`);
    say(`    请手动打开：${armed.authorizeUrl}`);
  }
} else {
  say('[i] --no-open：跳过打开浏览器。请手动打开上面的授权地址。');
}

// 4) 认领并开始等待。
const claim = await call('/claim', 'POST', { attempt: armed.attempt });
if (claim.payload?.ok !== true) {
  say(`[✖] /claim 失败：${claim.payload?.error ?? `HTTP ${claim.status}`}`);
  await printLog();
  process.exit(1);
}
say(`[i] 开始等授权，最长 ${WAIT} 秒。请在浏览器里确认代码并点 Authorize…`);

// 5) 轮询状态（/peek 不联网，读宿主缓存）。
const deadline = Date.now() + WAIT * 1000;
let last = '';
let connected = false;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const peek = await call('/peek');
  const view = peek.payload?.status ?? {};
  const line =
    view.connected === true
      ? `已连接（${view.login ?? '?'}）`
      : view.pending !== undefined
        ? `等待授权（码 ${view.pending.userCode || '回调'}，剩余 ${Math.max(0, Math.round(((view.pending.expiresAt ?? Date.now()) - Date.now()) / 1000))}s）`
        : view.error !== undefined
          ? `未连接：${view.error}`
          : '未连接';
  if (line !== last) {
    say(`[i] ${clock()} ${line}`);
    last = line;
  }
  if (view.connected === true) {
    connected = true;
    break;
  }
  if (view.pending === undefined && view.error !== undefined) break;
}

await printLog();
if (connected) {
  say('[✔] 授权完成，令牌已写入 DSH 凭据库。');
  process.exit(0);
}
say('[✖] 没有连上（超时或失败）。上面日志里能看到是哪一步、什么原因。');
process.exit(1);

async function printLog() {
  const log = await call('/log?limit=20');
  const file = log.payload?.meta?.file;
  say('');
  say('--- 连接日志（最近 20 条）---');
  for (const entry of log.payload?.entries ?? []) {
    say(`${clock()} [${entry.level}] ${entry.event}: ${entry.message}`);
  }
  if (file) say(`日志文件：${file}`);
}
