/**
 * 配置：出厂常量 + 归一化。
 *
 * 刻意**不**依赖 `@deepseek-ai/schemastery`：宿主把插件模块 import 进来时，
 * 裸名（`@deepseek-ai/*`）的解析并不保证对任意插件目录都成立——实测用普通 Node
 * 从 profile 里 import 别的插件时 `Cannot find package '@deepseek-ai/schemastery'`。
 * 本插件只依赖 Node 内置模块和 cordis 上下文提供的服务，于是「能不能装、能不能加载」
 * 不再取决于解析细节，也更容易复用到别的客户端。
 *
 * 代价：没有 schema 就没有设置页自动表单（我们用自己的卡片做 UI），也没有 schema 校验，
 * 所以这里用 {@link normalizeConfig} 把行配置收敛成一份带默认值、类型正确的对象。
 *
 * @module dsh-github-connect/config
 */

/** GitHub CLI 使用的公开 device-flow client id（公开标识，不是密钥，任何人都可以用）。 */
export const PUBLIC_CLIENT_ID = '178c6fc778ccc68e1d6a';

/**
 * github.com 的备用入口。
 *
 * 用于 DNS 被污染/解析到黑洞地址的网络（本机就是这种情况：github.com 的默认解析结果
 * TCP 一直超时；DoH 能查到 A 记录，但查到的 IP 同样连不上，所以不能只靠 DoH）。
 * 换 IP 时 **TLS SNI 与 Host 头仍保持 githubHost**，证书照常按域名校验。
 *
 * 可用性会漂移，实测：2026-10-30 深夜只有 140.82.121.3 能返回 200 设备码，
 * 10-31 就变成 140.82.112.3（121.3 变黑洞）。所以：
 *  - 这里放一个**较宽**的候选集合；传输层会**并发竞速**，谁先给出 2xx 用谁
 *    （顺序回退会被「TCP 通、但答 404/400」的边缘节点截胡）；
 *  - 传输层还会**记住本次进程里成功的那个入口**，后续请求直接打它。
 * 需要重新摸底时跑 `tools/probe-device-code.mjs`（逐入口实测）或 `tools/probe-doh.mjs`
 * （顺带验证 DoH），把可用的填进行配置 `ipCandidates` 即可，不必改代码。
 */
export const DEFAULT_IP_CANDIDATES = Object.freeze([
  // 实测返回过 200 的两个，排在最前（也是「记住赢家」失效时的兜底）。
  '140.82.112.3',
  '140.82.121.3',
  // 同网段的其它常见入口：可能可用，也可能只是「TCP 通但答 404/400」，交给竞速淘汰。
  '140.82.113.3',
  '140.82.114.3',
  '140.82.116.3',
  '140.82.112.4',
  '140.82.113.4',
  '140.82.114.4',
  '140.82.121.4',
  '20.205.243.166',
]);

/** 出厂默认配置。 */
export const DEFAULT_CONFIG = Object.freeze({
  refName: 'GITHUB_TOKEN',
  scopes: 'repo read:org',
  flow: 'auto',
  clientId: PUBLIC_CLIENT_ID,
  clientSecret: '',
  githubHost: 'github.com',
  githubProtocol: 'https',
  githubPort: 0,
  apiHost: 'api.github.com',
  ipCandidates: DEFAULT_IP_CANDIDATES,
  /**
   * `apiHost` 自己的备用入口，默认**留空**。
   *
   * `ipCandidates` 是 github.com 的边缘地址，套到 api.github.com 上只会拿到 301（错 vhost），
   * 所以两个主机各用各的列表。本机实测直连 api.github.com 正常；哪天它也被挡，用
   * `tools/probe-api-verify.mjs` 量出 api 侧可用的地址填这里（实测 140.82.112.5/113.5/114.5/121.6 可用）。
   */
  apiIpCandidates: [],
  preferDirect: true,
  callbackPort: 8919,
  requestTimeoutMs: 20_000,
});

const FLOWS = new Set(['auto', 'device', 'callback']);

const asString = (value, fallback, { allowEmpty = false } = {}) => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed === '' && !allowEmpty) return fallback;
  return trimmed;
};

const asInteger = (value, fallback, { min, max }) => {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.trunc(parsed);
  if (rounded < min) return min;
  if (max !== undefined && rounded > max) return max;
  return rounded;
};

/**
 * 把行配置（cordis.patch.yml 或 profile overrides 里写的）收敛成一份可用的配置：
 * 缺项补默认值、类型不对就用默认值、数值夹到合法区间。
 * @param raw - 行配置（任何形状，通常来自 patch）。
 * @returns 归一化后的配置（新对象）。
 */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  const candidates = Array.isArray(input.ipCandidates)
    ? input.ipCandidates.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
    : DEFAULT_CONFIG.ipCandidates;
  const apiCandidates = Array.isArray(input.apiIpCandidates)
    ? input.apiIpCandidates.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
    : DEFAULT_CONFIG.apiIpCandidates;

  return {
    refName: asString(input.refName, DEFAULT_CONFIG.refName),
    scopes: asString(input.scopes, DEFAULT_CONFIG.scopes),
    flow: FLOWS.has(input.flow) ? input.flow : DEFAULT_CONFIG.flow,
    clientId: asString(input.clientId, DEFAULT_CONFIG.clientId),
    clientSecret: asString(input.clientSecret, DEFAULT_CONFIG.clientSecret, { allowEmpty: true }),
    githubHost: asString(input.githubHost, DEFAULT_CONFIG.githubHost),
    githubProtocol: input.githubProtocol === 'http' ? 'http' : 'https',
    githubPort: asInteger(input.githubPort, DEFAULT_CONFIG.githubPort, { min: 0, max: 65_535 }),
    apiHost: asString(input.apiHost, DEFAULT_CONFIG.apiHost),
    ipCandidates: candidates.length === 0 ? DEFAULT_CONFIG.ipCandidates : candidates,
    apiIpCandidates: apiCandidates,
    preferDirect: input.preferDirect === false ? false : DEFAULT_CONFIG.preferDirect,
    callbackPort: asInteger(input.callbackPort, DEFAULT_CONFIG.callbackPort, { min: 0, max: 65_535 }),
    requestTimeoutMs: asInteger(input.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs, { min: 1_000, max: 600_000 }),
  };
}
