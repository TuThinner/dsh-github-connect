/**
 * 连接日志：把「点一次连接到底发生了什么」写成可回看的记录。
 *
 * 为什么单独一个模块：
 *  - 卡片只能看到自己那一侧（请求发没发出去），宿主只能看到自己这一侧
 *    （拿到没拿到设备码、浏览器到底有没有被叫起来、轮询结果）。用户问的
 *    「页面有没有打开、最后有没有连上、报的什么错」横跨两侧，所以两侧都往
 *    同一个落盘文件里写，卡片再把它读出来显示。
 *  - 需要的证据是**事后可查**：宿主的 `ctx.logger` 输出随进程消失，桌面壳只在
 *    崩溃时才留日志。所以这里自己写 JSONL，落到 `<DSH_HOME>/logs/dsh-github-connect/`。
 *
 * 硬约束：令牌 / clientSecret / device_code **永远不写**。进入日志的对象先过
 * {@link redact}（按字段名剔除 + 值里的机密形态打码），再由 {@link scrubText} 收尾。
 *
 * @module dsh-github-connect/log
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 机密形态：GitHub 令牌、通用 sk- 密钥。日志里出现就打码。 */
const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
];

/** 字段名命中这些就整值剔除（比打码更彻底：连长度都不留）。 */
const SECRET_KEYS = /^(?:token|access_?token|refresh_?token|device_?code|user_?code|client_?secret|secret|password|authorization)$/i;

/** 一天一个文件，保留期到了就删。 */
const FILE_NAME = /^connect-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

/** 日志目录：跟 DSH 的其它运行产物放在一起，不往插件目录里写。 */
export function defaultLogDir(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(home, 'logs', 'dsh-github-connect');
}

/** 把字符串里的机密形态打码。宿主与浏览器两侧都可能是不可信输入。 */
export function scrubText(text) {
  let output = String(text);
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, '[redacted]');
  // 设备码本身不是密钥，但它是「一次性的凭据」，日志里只留后半段便于对照。
  return output;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/**
 * 深拷贝并剔除机密字段；数组、对象、字符串都过一遍，深度上限 4 层防环。
 * @param value - 任意可序列化值
 * @param depth - 当前深度（内部用）
 */
export function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 4) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redact(entry, depth + 1));
  if (isPlainObject(value)) {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEYS.test(key)) continue;
      output[key] = redact(entry, depth + 1);
    }
    return output;
  }
  return scrubText(String(value));
}

/** 本地日期（日志文件名用；用户看的是本地时间，不是 UTC 日期）。 */
function localDate(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 建一个连接日志器。
 *
 * @param {object} [options]
 * @param {string} [options.dir] 落盘目录（默认 {@link defaultLogDir}）
 * @param {number} [options.retentionDays=14] 保留天数，启动时清一次旧的
 * @param {string} [options.version] 插件版本，写进启动那一条
 * @param {(level: 'info'|'warn'|'error', message: string, data?: object) => void} [options.mirror]
 *   同时转给 `ctx.logger`，让 `dsh` 自己的日志里也能看到（可选）
 * @param {() => number} [options.now] 时钟（测试注入）
 * @param {number} [options.maxEntries=400] 内存里保留多少条给卡片读
 */
export function createConnectLog({ dir, retentionDays = 14, version = '', mirror, now = () => Date.now(), maxEntries = 400 } = {}) {
  const directory = typeof dir === 'string' && dir !== '' ? dir : defaultLogDir();
  const entries = [];
  let seq = 0;
  let fileError;
  let directoryReady = false;
  /** 当前文件句柄按天切：跨零点时自动换文件。 */
  let currentDate;

  function ensureDirectory() {
    if (directoryReady) return true;
    try {
      mkdirSync(directory, { recursive: true });
      directoryReady = true;
      return true;
    } catch (error) {
      fileError = `建日志目录失败：${error?.message ?? error}`;
      return false;
    }
  }

  /** 启动时清一次过期文件；出错不影响记日志。 */
  function prune() {
    if (!ensureDirectory()) return;
    const cutoff = now() - Math.max(retentionDays, 1) * 24 * 60 * 60 * 1000;
    let names;
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of names) {
      const match = FILE_NAME.exec(name);
      if (match === null) continue;
      const stamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      if (stamp >= cutoff) continue;
      try {
        unlinkSync(join(directory, name));
      } catch {
        /* 被别的进程占着就下次再删 */
      }
    }
  }

  function filePath(ms) {
    return join(directory, `connect-${localDate(ms)}.jsonl`);
  }

  /**
   * 写一条。
   * @param {'info'|'warn'|'error'} level
   * @param {string} event 机器可读的事件名（`arm.ok` / `open.fail` / `poll.expired` …）
   * @param {string} message 给人看的一句话
   * @param {object} [data] 附加事实（会脱敏；不接受令牌）
   */
  function write(level, event, message, data) {
    const ms = now();
    const record = {
      seq: (seq += 1),
      ms,
      time: new Date(ms).toISOString(),
      level,
      event,
      message: scrubText(message ?? ''),
      ...(version === '' ? {} : { version }),
    };
    if (data !== undefined) {
      const clean = redact(data);
      if (clean !== null && clean !== undefined && Object.keys(clean).length > 0) record.data = clean;
    }

    entries.push(record);
    if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);

    if (mirror !== undefined) {
      try {
        mirror(level, `[dsh-github-connect] ${event}: ${record.message}`, data === undefined ? undefined : redact(data));
      } catch {
        /* 镜像日志失败不影响主日志 */
      }
    }

    if (!ensureDirectory()) return record;
    const date = localDate(ms);
    if (currentDate !== date) currentDate = date;
    try {
      appendFileSync(filePath(ms), `${JSON.stringify(record)}\n`, 'utf8');
    } catch (error) {
      // 只记第一次失败，避免每行都覆盖真正的根因。
      fileError ??= `写日志失败：${error?.message ?? error}`;
    }
    return record;
  }

  prune();

  return {
    /** 插件启动那一条：版本 + 目录，方便事后对照。 */
    start(facts = {}) {
      return write('info', 'log.start', `连接日志已就绪（v${version || '?'}）`, { directory, ...facts });
    },
    info: (event, message, data) => write('info', event, message, data),
    warn: (event, message, data) => write('warn', event, message, data),
    error: (event, message, data) => write('error', event, message, data),
    /**
     * 最近若干条（卡片轮询读它）。
     * @param {number} [limit=50]
     * @param {{ since?: number }} [options] 只要 seq 大于 since 的
     */
    recent(limit = 50, { since } = {}) {
      const filtered = since === undefined ? entries : entries.filter((entry) => entry.seq > since);
      return filtered.slice(-Math.max(1, Math.min(limit, 400)));
    },
    /** 给 `/log` 端点的元信息。 */
    describe() {
      return {
        directory,
        file: filePath(now()),
        retentionDays,
        entries: entries.length,
        degraded: fileError,
      };
    },
    /** 仅测试/诊断用：文件是否存在、大小。 */
    stat() {
      try {
        const target = filePath(now());
        return existsSync(target) ? { path: target, bytes: statSync(target).size } : { path: target, bytes: 0 };
      } catch (error) {
        return { path: undefined, bytes: 0, error: error?.message ?? String(error) };
      }
    },
  };
}
