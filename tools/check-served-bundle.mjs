/**
 * 检查「正在运行的客户端」是否已经把本插件纳入客户端模块图。
 *
 * 做法：拉取 Web 壳的 index.html，看宿主注入的 `window.__DSH_BOOT__` 里有没有我们的
 * 条目 id 与其 client 包 URL（URL 里带 revision 哈希，所以不能靠拼路径猜），
 * 再把那个 URL 抓下来确认真的是我们的模块。
 *
 * 用法：node tools/check-served-bundle.mjs [http://127.0.0.1:<port> ...]
 */
const candidates = process.argv.slice(2);
const bases = candidates.length > 0 ? candidates : ['http://127.0.0.1:1769', 'http://127.0.0.1:3928'];
const OURS = 'dsh-github-connect';
const CONTROL = '@deepseek-ai/dsh-client-ui-settings-retry';

let ok = 0;
for (const base of bases) {
  // 先问插件自己的端点：它不经过壳的会话鉴权，能直接回答「这一版宿主是不是真的加载了插件」。
  try {
    const response = await fetch(`${base}/dsh-github-connect/status`, { headers: { 'x-dsh-github-connect': '1' } });
    if (response.status === 200) {
      const payload = await response.json();
      const config = payload?.config ?? {};
      const generation = config.preferDirect === undefined ? '旧（没有 preferDirect 字段）' : '新（preferDirect 已上线）';
      console.log(`\n=== ${base} === 插件端点活着 ✔`);
      console.log(`  已连接：${payload?.status?.connected === true ? `是（${payload.status.login ?? '?'}）` : '否'}`);
      console.log(`  这一版的代码：${generation}`);
      console.log(`  凭据引用名：${config.refName ?? '?'}；生效流程：${config.effectiveFlow ?? '?'}；入口数：${Array.isArray(config.ipCandidates) ? config.ipCandidates.length : '?'}`);
      ok += 1;
    } else {
      console.log(`\n=== ${base} === 插件端点返回 ${response.status}（这一版宿主还没加载本插件，或端点被拦）`);
    }
  } catch (error) {
    console.log(`\n=== ${base} === 端点连不上：${error?.cause?.code ?? error?.code ?? error?.message}`);
  }

  let html;
  try {
    const response = await fetch(base, { redirect: 'follow' });
    html = await response.text();
    console.log(`\n=== ${base} === status=${response.status} bytes=${html.length}`);
    if (response.status === 401 || response.status === 403) {
      console.log('  需要鉴权（桌面/浏览器壳要走会话令牌），本脚本无法判定 —— 请改用 tools/boot-probe.mjs 的 PHASE D。');
      continue;
    }
  } catch (error) {
    console.log(`\n=== ${base} === ERR ${error?.cause?.code ?? error?.code ?? ''} ${String(error?.message ?? error).slice(0, 70)}`);
    continue;
  }

  const inGraph = html.includes(OURS);
  console.log(`  客户端模块图里有本插件：${inGraph ? '是 ✔' : '否 ✘'}`);
  console.log(`  （对照组 retry 插件在图中：${html.includes(CONTROL) ? '是 ✔' : '否 ✘'}）`);
  if (!inGraph) continue;

  // 找出宿主给我们的包地址（带 rev 查询串），逐个抓取确认内容。
  const urls = [
    ...new Set(
      [...html.matchAll(new RegExp(`/plugins/${OURS}/[^"'\\\\\\s]+`, 'g'))].map((match) => match[0].replaceAll('\\u0026', '&')),
    ),
  ];
  console.log(`  图中给出的包地址：${urls.slice(0, 3).join(' , ') || '(未在 HTML 里找到，可能藏在脚本变量里)'}`);
  for (const url of urls.slice(0, 2)) {
    try {
      const response = await fetch(`${base}${url}`);
      const text = await response.text();
      const right = response.status === 200 && text.includes('__ModuleLoader__.load') && text.includes(OURS);
      console.log(
        `  ${right ? 'OK  ' : 'BAD '} ${url.slice(0, 70)} status=${response.status} bytes=${text.length} ` +
          `moduleLoader=${text.includes('__ModuleLoader__.load')} bundleConfig=${text.includes('plugins.bundle.config')}`,
      );
      if (right) ok += 1;
    } catch (error) {
      console.log(`  ERR  ${url.slice(0, 70)} ${String(error?.message ?? error).slice(0, 60)}`);
    }
  }
}

console.log(
  ok > 0
    ? '\n结论：正在运行的宿主已经在提供本插件的客户端包（渲染效果仍需在界面里看）。'
    : '\n结论：正在运行的宿主还没有本插件的客户端包 —— 需要重启客户端（bundle 在启动时组合）。',
);
process.exit(ok > 0 ? 0 : 1);
