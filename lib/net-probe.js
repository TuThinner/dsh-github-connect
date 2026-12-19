/**
 * 授权页可达性探测。
 *
 * 用户看到的失败有两种完全不同的原因，日志里必须能分开：
 *  1. **页面没被叫起来**（弹窗拦截 / 系统没有默认浏览器）—— 打开动作本身失败；
 *  2. **页面起来了但打不开**（DNS 被污染、TCP 黑洞、TLS 被重置）—— 打开动作成功，网络不通。
 *
 * 这里做的是第 2 类的证据：像浏览器那样先解析域名，再对**域名**做 TLS 握手
 * （SNI = 域名，证书照常校验），因此结果能代表「浏览器此刻能不能打开这个地址」。
 *
 * 刻意不复用 oauth.js 的 IP 竞速传输层：那套是给「拿设备码」用的，会走备用 IP，
 * 而浏览器不走备用 IP —— 用它探测会把「浏览器打不开」误报成「可达」。
 *
 * @module dsh-github-connect/net-probe
 */

import { lookup } from 'node:dns/promises';
import { connect as tlsConnect } from 'node:tls';

/** 超时按「总时长」算，不是每个阶段各给一份。 */
const DEFAULT_TIMEOUT_MS = 6000;

/**
 * 探测一个 HTTPS 地址的主机是否可达。
 *
 * @param {string} host 主机名（例如 `github.com`，不带协议）
 * @param {{ port?: number, timeoutMs?: number, now?: () => number }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   host: string,
 *   port: number,
 *   ip?: string,
 *   ms: number,
 *   signature: 'tls-ok'|'dns-failed'|'tcp-timeout'|'tls-reset'|'tls-error'|'aborted',
 *   error?: string,
 * }>}
 */
export async function probeHost(host, options = {}) {
  const port = Number.isInteger(options.port) && options.port > 0 ? options.port : 443;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const started = now();
  const base = { host, port };

  let address;
  try {
    const resolved = await lookup(host);
    address = resolved.address;
  } catch (error) {
    return {
      ...base,
      ok: false,
      ms: now() - started,
      signature: 'dns-failed',
      error: `域名解析失败：${error?.code ?? ''} ${error?.message ?? error}`.trim(),
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    const socket = tlsConnect({
      host: address,
      port,
      servername: host,
      rejectUnauthorized: true,
      timeout: timeoutMs,
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve({ ...base, ip: address, ms: now() - started, ...result });
    };

    socket.once('secureConnect', () => finish({ ok: true, signature: 'tls-ok' }));
    socket.once('timeout', () =>
      finish({ ok: false, signature: 'tcp-timeout', error: `连接超时（${timeoutMs}ms 内没有完成 TLS 握手）` }),
    );
    socket.once('error', (error) => {
      const code = error?.code ?? '';
      const signature = code === 'ECONNRESET' ? 'tls-reset' : code === 'ETIMEDOUT' ? 'tcp-timeout' : 'tls-error';
      finish({ ok: false, signature, error: `${code === '' ? '' : `${code}: `}${error?.message ?? error}` });
    });
  });
}

/**
 * 从授权地址里取出要探测的主机与端口。
 * @param {string} url
 * @returns {{ host: string, port: number } | undefined}
 */
export function probeTargetOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return undefined;
    return { host: parsed.hostname, port: parsed.port === '' ? 443 : Number(parsed.port) };
  } catch {
    return undefined;
  }
}
