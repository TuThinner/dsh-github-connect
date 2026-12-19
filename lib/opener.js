/**
 * 在**系统默认浏览器**里打开一个地址。
 *
 * 为什么需要宿主来做这件事（而不是渲染进程里 `window.open`）：
 *  - 桌面壳把主窗口的 `window.open` 统一接管：`lib/main.js` 里
 *    `setWindowOpenHandler` 对 http/https 调 `shell.openExternal`，然后一律
 *    `{ action: 'deny' }`；这依赖「用户手势」这条前提，而本插件原来是在
 *    `useEffect` 里（设备码异步拿到之后）才调的 —— 已经离开手势，Chromium
 *    的弹窗拦截会直接把它吞掉，表现就是「点了连接，没有任何页面出现」。
 *  - 宿主侧打开不依赖手势、不依赖浏览器策略，还能把「到底调了哪条命令」写进日志。
 *
 * 安全：只放行 http/https、不允许 URL 里带账号密码、主机名必须在白名单里
 * （默认只允许 GitHub 主机）。端点本身还有同源 + 自定义头双校验。
 *
 * @module dsh-github-connect/opener
 */

import { spawn } from 'node:child_process';

/** 只要等这么久：拿到 spawn 就算交出去了，不阻塞等浏览器退出。 */
const SPAWN_CONFIRM_MS = 400;

/**
 * 校验并规范化要打开的地址。
 * @param {string} raw
 * @param {{ allowedHosts?: string[] }} [options]
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
export function validateOpenUrl(raw, { allowedHosts = [] } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: '缺少 url' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'url 不是合法地址' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: '只允许 http/https 地址' };
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'url 不能带账号密码' };
  if (allowedHosts.length > 0 && !allowedHosts.includes(parsed.hostname)) {
    return { ok: false, error: `只允许打开 ${allowedHosts.join(' / ')} 的地址` };
  }
  if (raw.length > 2048) return { ok: false, error: 'url 太长' };
  return { ok: true, url: parsed.href };
}

/**
 * 各平台的「用默认程序打开一个 URL」命令。
 *
 * - Windows：`rundll32 url.dll,FileProtocolHandler <url>` 走 ShellExecute，
 *   不经过 cmd 解析，URL 里的 `&` 不会被当成命令分隔符。
 * - macOS：`open <url>`。
 * - Linux：`xdg-open <url>`。
 *
 * @param {string} url
 * @param {NodeJS.Platform} platform
 */
export function openCommand(url, platform = process.platform) {
  if (platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url], method: 'rundll32' };
  if (platform === 'darwin') return { command: 'open', args: [url], method: 'open' };
  return { command: 'xdg-open', args: [url], method: 'xdg-open' };
}

/**
 * 建一个「用系统浏览器打开」的执行器。
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform] 平台（测试注入）
 * @param {Function} [options.spawnImpl] child_process.spawn（测试注入）
 * @param {string[]} [options.allowedHosts] 主机白名单
 */
export function createOpener({ platform = process.platform, spawnImpl = spawn, allowedHosts = [] } = {}) {
  /**
   * @param {string} raw
   * @returns {Promise<{ ok: boolean, method?: string, command?: string, url?: string, error?: string }>}
   */
  async function open(raw) {
    const checked = validateOpenUrl(raw, { allowedHosts });
    if (checked.ok !== true) return { ok: false, error: checked.error };

    const { command, args, method } = openCommand(checked.url, platform);
    let child;
    try {
      child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (error) {
      return { ok: false, method, command, error: `启动 ${command} 失败：${error?.message ?? error}` };
    }

    const settled = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        resolve(value);
      };
      child.once?.('error', (error) => finish({ ok: false, error: `${command} 启动失败：${error?.message ?? error}` }));
      child.once?.('spawn', () => finish({ ok: true }));
      // 已经 spawn 成功但没等到事件（有的平台不发 spawn）时，给一个短兜底。
      const timer = setTimeout(() => finish({ ok: true }), SPAWN_CONFIRM_MS);
      timer.unref?.();
    });

    try {
      child.unref?.();
    } catch {
      /* 已经退出 */
    }

    if (settled.ok !== true) return { ok: false, method, command, url: checked.url, error: settled.error };
    return { ok: true, method, command, url: checked.url };
  }

  return { open, validate: (raw) => validateOpenUrl(raw, { allowedHosts }), allowedHosts: [...allowedHosts] };
}
