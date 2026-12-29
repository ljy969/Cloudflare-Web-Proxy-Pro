/**
 * Cloudflare Web Proxy — Pro 版 v2.6（采用 cf-proxy-ex 的代理方式做更好版）
 *
 * v2.6 代理方式升级
 *  A. 根路径原始 URL 入口（照搬 cf-proxy-ex 的代理方式）：
 *     https://代理域名/https://目标站/任意路径 —— 直接代理，不再 302 到 /p/ 编码式。
 *     优势：URL 可读、可直接拼接；页面内无前导斜杠的相对地址由浏览器天然解析到
 *     正确目标（/https://site.com/dir/page 上的 img/x.png → /https://site.com/dir/img/x.png）；
 *     站点脚本读 location.pathname 拿到含目标站的可解析路径。无协议形式
 *     /example.com/a 302 补 https；/p/编码 与 /?url= 保留为兼容入口（GET 302 到
 *     根路径规范形式，POST 直通防方法丢失）。
 *  B. 源码级 location 替换 + __wpLocation 替身（照搬 cf-proxy-ex 的 ProxyLocation）：
 *     window.location 全部成员都是 [LegacyUnforgeable]，页面 JS 无法 hook，
 *     「location.href = 绝对地址」必然逃逸。服务端把 HTML（≤2MB）与 JS（≤4MB）
 *     源码中的 window.location / document.location / location.href / location.replace( /
 *     location.assign( / location= 替换为 __wpLocation：读 → 返回真实目标 URL（站点
 *     自检逻辑拿到正确值），写 → 经 toProxy 导航永不逃逸。替换带标识符边界断言
 *     （前缀不能是 . / 标识符字符 / 引号），不破坏 obj.location 与字符串字面量。
 *     大 HTML（>2MB）保持流式重写不受影响。
 *  C. MutationObserver 动态重写（照搬）：innerHTML/insertAdjacentHTML 解析产生的
 *     属性不经过 setAttribute hook，监听 documentElement 子树的节点插入与属性修改，
 *     动态补一轮 URL 重写并剥离动态加入的 integrity / crossorigin（SRI 校验必败）。
 *  D. script 加载失败重试（照搬）：error 捕获阶段对失败的 <script src> 去 integrity、
 *     重写地址后重挂一次，抢救被 SRI/CSP 拦截的关键脚本。
 *  E. 保留 v2.3/v2.4/v2.5 全部能力：三层缓存（浏览器 SWR + cf.cacheEverything +
 *     Cache API 显式层）、gzip 自适应直通、Cookie 父域链、Consent 预置、WebSocket/
 *     EventSource/Beacon 转发、防滥用体系。JS 响应进入重写链路后不再压缩直通
 *     （重写后的 JS 副本仍进显式缓存，二次加载零开销）。
 *
 * v2.5 更好版
 *  A. 可选访问密码（env.PASSWORD，留空 = 关闭，默认关闭、行为与 v2.4 完全一致）：
 *     cf-proxy-ex 的核心经验——无密码公开代理会被爬虫/扫描器轰炸，免费版每日
 *     10 万请求配额被耗尽后触发 Cloudflare 限速，这是「代理越用越慢」的现实
 *     根因之一。密码 cookie 仅存 SHA-256 摘要（非明文，泄露 cookie 不泄露密码）。
 *  B. 无凭证分级拒绝：导航请求返回密码页；子资源/XHR 直接 403 JSON——
 *     防止浏览器对整页资源逐个触发密码请求的风暴；凭证有效一律放行
 *     （含自动化脚本，自用友好）。
 *  C. 恶意爬虫拦截：Bytespider 等无视 robots.txt 的爬虫 UA 无凭证直接 403
 *     （cf-proxy-ex 选择污染结果，这里 403 更省 CPU 与带宽）；robots.txt 恒返回
 *     Disallow all，防止代理站被搜索引擎收录后遭到扫描滥用。
 *  D. URL 规范化修复（cf-proxy-ex #63 同款问题）：/p/HTTPS://EXAMPLE.COM 等大写
 *     host 形式与 Cloudflare URL Normalization 冲突会造成无限重定向/无法访问，
 *     现统一 302 到规范形式（URL.href 幂等，不会循环；仅 GET/HEAD，POST 直通
 *     避免方法丢失）。
 *
 * v2.4 专项提速二阶段（参考 cmliu/edgetunnel 的边缘加速思路）：
 *  A. 显式 Cache API 边缘缓存层（caches.default）：静态子资源先查 Worker 侧缓存，
 *     命中直接返回（零回源 RTT、零头部处理）。相比 cf.cacheEverything 的优势：
 *     · 不受源站 Cache-Control: private/no-store 限制（Google 图片正是 private，
 *       cf 层缓存不到，显式层可缓存）；
 *     · 本地 wrangler dev 与绑定自定义域名的生产环境均生效（workers.dev 上
 *       Cache API 是 no-op，此时仍有 cf.cacheEverything 层兜底，两层互补）；
 *     · 缓存的是「重写完成后」的最终响应，命中路径上没有任何转换开销。
 *  B. gzip 压缩直通：静态子资源（需重写的 HTML/CSS 除外）回源时显式请求
 *     accept-encoding: gzip，若上游返回压缩体则连头带体直接透传（不解压、
 *     不重压），跨洋回源带宽可省 60-80%，并省掉 Worker 侧解压 CPU。
 *     运行时自适应：读响应首 2 字节魔数（1f 8b）判断 body 是否真压缩——
 *     workerd 本地会自动解压却保留失效的 content-encoding 头，此时剥头透传
 *     明文；生产边缘若真透传压缩体则保留头直通。两种行为均正确。
 *  C. X-Cache: HIT/MISS 响应头：边缘缓存命中可观测（也供自动化测试断言）。
 *  D. 部署侧提速指南（README）：绑定自定义域名（workers.dev 在部分地区 DNS
 *     污染/绕路，是「用代理慢」的第一大根因）+ 优选 IP（edgetunnel 社区做法）。
 *
 * v2.3 专项提速（用户反馈「代理上网速度太慢」）：
 *  A. 静态子资源识别改为「Sec-Fetch-Dest + 文件扩展名」双维度：
 *     此前仅按扩展名启用边缘缓存，Wikipedia 的 /w/load.php?modules=...（无扩展名的
 *     数百 KB CSS/JS 包）、Google 的 ?sz= 图片等完全缓存不到；现在按浏览器声明的
 *     资源用途（style/script/image/font/media/...）识别，命中面大幅扩大。
 *  B. 边缘缓存 TTL 分层（cacheTtlByStatus）：2xx 存 4 小时、3xx 存 1 小时、
 *     其他 60 秒（此前一律 1 小时）。
 *  C. 浏览器侧缓存（重复访问提速的关键）：静态子资源统一下发
 *     Cache-Control: public, max-age=600, stale-while-revalidate=604800 ——
 *     此前原样透传目标站的 private, max-age=0，导致每次翻页所有 JS/CSS/图片
 *     都重新走一遍代理；现在 10 分钟内直接用本地缓存，过期后先返回旧资源再后台更新。
 *  D. 静态子资源响应不再透传/转存 Set-Cookie：防止边缘缓存把 A 用户的会话回放给 B。
 *  E. hook.js 改为长缓存（max-age=86400）并以 ?v= 版本化注入，每次页面加载
 *     省掉一次 no-cache 再验证往返（此前每个页面都重新拉 hook）。
 *  F. wrangler.toml 启用 Smart Placement（免费）：流量命中时自动把 Worker
 *     调度到离源站更近的位置，缩短回源 RTT。
 *
 * v2.2 修复「回到代理主页被劫持到上次访问的站点」：
 *  A. 根路径 / 恒定展示代理首页：此前 / 会按 wp_last cookie 重定向到最近访问的
 *     站点，导致访问过任意网站后输入代理域名永远打不开首页，只能手动删 Cookie。
 *  B. 首页新增「继续上次访问」快捷入口：读取 wp_last 展示最近站点，一键返回
 *     （弥补 SPA 把地址栏改写成裸 / 后刷新落回首页的场景）。
 *  C. wp_last 职责收窄为「服务端非根裸路径兜底」（favicon 等漏网资源转发），
 *     不再参与根路径路由。
 *  D. hook 端 bareToProxy 改按当前页面目标站（BASE origin）解析裸路径，
 *     多标签场景下不再被其他标签页刷新的 wp_last 带偏。
 *
 * v2.1 针对用户反馈「Google / YouTube / Wikipedia 打不开」的专项修复：
 *  A. Cookie 父域链：Domain=.google.com 等域级 Cookie 按 registrable domain 存取，
 *     consent.google.com 写入的 SOCS/CONSENT 在 www.google.com 也能还原（此前丢失 → 同意墙死循环）
 *  B. 转存 Cookie 统一 SameSite=None; Secure：iframe / 嵌入场景（Google 登录、YouTube 播放器）不再丢 Cookie
 *  C. Google 系上游 Cookie 预置（CONSENT / SOCS），绕过 EU 同意页跳转循环
 *  D. 写操作（POST/PUT/...）伪装 Origin 为目标站，避免上游 CSRF/CORS 校验拒绝
 *  E. Referer 保真：客户端发来的代理页 URL 还原为真实目标页 URL（此前一律伪造成根路径）
 *  F. User-Agent 透传（客户端真实 UA），避免恒定 UA 被指纹识别
 *  G. 静态资源（css/js/图片/字体/媒体）启用 Cloudflare 边缘缓存，缓解 Wikipedia 等站点限流
 *  H. 客户端 Hook 修复：
 *     - 原 location.href/assign/replace hook 实际是空操作（Location 成员为 LegacyUnforgeable，
 *       描述符在实例上且不可配置，从 prototype 上取到 undefined），已移除并替换为：
 *       · 全局 click 捕获：未重写的绝对链接一律 preventDefault + 导航到代理 URL（防逃逸）
 *       · document.URL / documentURI / baseURI 伪装为目标 URL（location 对象本身无法伪装）
 *       · toProxy 同域分支重写：worker 域裸路径按当前页面目标站（BASE）兜底，不再误编码
 *     - 新增 EventSource / navigator.sendBeacon hook，Service Worker 注册拒绝 + 残留反注册
 *  I. HTML 重写补齐：button/input[formaction]、iframe[srcdoc]；响应头补删 alt-svc / nel
 *
 * 既有能力（v2.0）：
 *  1. 双模式 URL：/p/原始网址 与 /p/编码网址，兼容旧 /?url= 入口
 *  2. HTML 流式重写：12 类标签属性、srcset、内联 style、<style> 块；删 CSP/integrity/crossorigin
 *  3. CSS url() / @import 重写（按 CSS 自身 URL 解析相对路径）
 *  4. JS Hook：fetch / XHR / window.open / setAttribute / DOM 反射属性 / history.pushState /
 *     WebSocket / document.cookie 全部自动走代理
 *  5. Cookie 域转换（wp_<host>__ 前缀隔离）+ 还原回注
 *  6. 3xx / meta refresh / Refresh 头重写，跳转不逃逸；WebSocket 101 透传
 *  7. 兜底代理：页面漏网的裸路径请求按 wp_last cookie 记录的最近目标站自动转发（根路径除外）
 */

const PREFIX = '/p/';            // 兼容入口前缀（v2.0-v2.5 编码式，GET 302 到根路径形式）
const HOOK_PATH = '/__wp/hook.js';
const HOOK_VER = '2.6';           // hook 内容变更时递增，用于击穿浏览器长缓存
// v2.6 源码级 location 替换的体积上限（超过则保持流式，不做替换）
const HTML_REPLACE_MAX = 2 * 1024 * 1024;
const JS_REPLACE_MAX = 4 * 1024 * 1024;
const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// v2.6（参考 cf-proxy-ex）：源码级 location 替换规则（详见 replaceLocationRefs 处注释）
const LOC_SUBS = [
  [/(?<![.\w$'"])window\.location\b/g, 'window.__wpLocation'],
  [/(?<![.\w$'"])document\.location\b/g, 'document.__wpLocation'],
  [/(?<![.\w$'"])location\.href\b/g, '__wpLocation.href'],
  [/(?<![.\w$'"])location\.replace\(/g, '__wpLocation.replace('],
  [/(?<![.\w$'"])location\.assign\(/g, '__wpLocation.assign('],
  [/(?<![.\w$'"])location\s*=(?![=>])/g, '__wpLocation ='],
  // v2.7 裸别名、其它成员以及 parent/top/self.location（同样不误伤 obj.location）
  [/(?<![.\w$'"])(?:window\.)?(?:parent|top|self)\.location\b/g, '__wpLocation'],
  [/([=(:,?]\s*)location(?=\s*[;,)\]}])/g, '$1__wpLocation'],
  [/\breturn\s+location(?=\s*[;,)\]}])/g, 'return __wpLocation'],
  [/(?<![.\w$'"])location\.(?=[A-Za-z_$])/g, '__wpLocation.'],
];

// v2.4 显式边缘缓存（Cache API）参数
const EDGE_TTL = 14400;                 // 边缘缓存 4 小时（与 cf 层 2xx TTL 一致）
const EDGE_CACHE_MAX_BYTES = 8 * 1024 * 1024;  // 超过 8MB 的资源不入显式缓存（视频/大文件直接流式透传）
// 需要服务端重写（因此不能压缩直通）的目标路径判定：HTML 走 dest=document，
// CSS 走 dest=style 或 .css 扩展名
const MEDIA_EXT_RE = /\.(?:mp4|m4v|webm|mkv|mov|avi|mp3|ogg|wav|m4a|flac|aac|opus)$/i;

// 这些 scheme 不做重写
const SKIP_SCHEME = /^(data:|blob:|javascript:|mailto:|about:|tel:|sms:|urn:|#)/i;
// upstream 请求中需要清理的头（避免跨站特征/干扰）
const STRIP_REQ_HEADERS = new Set([
  'host', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker',
  'cf-ew-preview-syntax', 'cf-trace-id', 'true-client-ip', 'x-real-ip', 'cdn-loop',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
  'accept-encoding', 'content-length', 'connection', 'keep-alive',
  'upgrade-insecure-requests',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding',
]);
// upstream 响应中需要删除的头（防止浏览器侧拦截代理页面）
const STRIP_RESP_HEADERS = [
  'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'clear-site-data',
  'report-to', 'content-encoding', 'content-length', 'alt-svc', 'nel',
];
const MAX_REWRITE_BYTES = 4 * 1024 * 1024; // 超过 4MB 的 CSS 不做重写，直接透传

// 静态资源扩展名：GET 请求启用边缘缓存（缓解 Wikipedia 等按 IP 限流的目标站）
const ASSET_RE = /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|m4v|webm|mp3|ogg|wav|m4a|flac|wasm)$/i;

// 浏览器声明为静态用途的 Sec-Fetch-Dest 值（v2.3：无扩展名的大资源包依靠它识别）
const STATIC_DESTS = new Set(['style', 'script', 'image', 'font', 'video', 'audio', 'track', 'embed', 'object', 'worker']);

// 浏览器侧静态资源缓存策略：10 分钟内直接用本地缓存，之后先返旧资源、后台异步更新
const BROWSER_CACHE_CC = 'public, max-age=600, stale-while-revalidate=604800';

// Google 系 consent 预置 Cookie：无用户 Cookie 时注入，跳过 EU 同意页跳转循环
const CONSENT_SEEDS = { CONSENT: 'YES+cb.20240101-00-p0.en+FX+000', SOCS: 'CAI' };
const GOOGLE_FAMILY_RE = /(^|\.)(google\.[a-z.]+|youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/i;

/* v2.5 防滥用（参考 cf-proxy-ex）：访问密码 + 爬虫拦截
 * 密码经 env.PASSWORD 配置（wrangler.toml [vars] 或 Dashboard Secret），
 * 留空 = 关闭，默认关闭、行为与 v2.4 完全一致。 */
const AUTH_COOKIE = 'wp_auth';
const AUTH_SALT = 'cf-web-proxy-pro:v2.5:';
/** 已知无视 robots.txt 的恶意/营销爬虫：无凭证时直接 403，省下配额与 CPU */
const BOT_UA_RE = /bytespider|petalbot|semrushbot|ahrefsbot|mj12bot|dotbot|amazonbot|gptbot|ccbot|claudebot|bingpreview|yandexbot|dataforseo|serpstatbot|barkrowler/i;
const ROBOTS_TXT = 'User-Agent: *\nDisallow: /\n';

/* v2.7 安全与稳定性加固（借鉴 bare-server-worker 的头部白名单与 OmniBox 的环境变量配置思路）
 * - UPSTREAM_TIMEOUT_MS：只限制「等待响应头」阶段，响应头到达后清除计时器，大视频正文不受影响；
 * - 目标守卫：拒绝回环 / 内网 / 链路本地 / 元数据地址、单段主机名、代理自身域名（防止循环转发耗尽配额）；
 * - env.BLOCKED_HOSTS：逗号分隔的额外封禁域名（含子域名）；
 * - env.ALLOW_PRIVATE_TARGETS='true'：仅放宽内网地址检查，供本地 wrangler dev 联调，线上请勿设置。 */
const UPSTREAM_TIMEOUT_MS = 25000;
const PRIVATE_HOST_SUFFIX_RE = /\.(?:local|localhost|internal|lan|home\.arpa|intranet|corp)$/i;
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data']);

function parseIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

function isPrivateIPv4([a, b]) {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||   // CGNAT
    (a === 198 && (b === 18 || b === 19));  // 基准测试网段
}

function isPrivateIPv6(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h.includes(':')) return false;
  if (h === '::' || h === '::1') return true;
  if (/^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true; // 链路本地 / ULA
  // IPv4 映射地址：URL 会规范化为十六进制（::ffff:7f00:1），两种写法都要识别
  let m = /^::ffff:(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) return isPrivateIPv4(m.slice(1).map(Number));
  m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (m) {
    const hi = parseInt(m[1], 16);
    const lo = parseInt(m[2], 16);
    return isPrivateIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  return false;
}

/** 返回拒绝原因（字符串）；允许则返回 null。只做主机名与字面量判断，DNS 解析后的内网地址由 Cloudflare 出口网络兜底。 */
function targetBlockReason(target, selfHost, env) {
  if (!/^https?:$/.test(target.protocol)) return '仅支持 http/https 目标';
  const host = target.hostname.toLowerCase();
  if (!host) return '目标地址缺少主机名';
  if (target.host.toLowerCase() === selfHost) return '目标指向代理自身，已拒绝以防止循环转发';
  const extra = String((env && env.BLOCKED_HOSTS) || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (extra.some((d) => host === d || host.endsWith('.' + d))) return '目标域名已被管理员封禁';
  if (String((env && env.ALLOW_PRIVATE_TARGETS) || '').toLowerCase() === 'true') return null;
  if (isPrivateIPv6(host)) return '目标为内网或回环地址';
  if (host.includes(':')) return null; // 公网 IPv6 字面量
  const v4 = parseIPv4(host);
  if (v4) return isPrivateIPv4(v4) ? '目标为内网、回环或保留地址' : null;
  if (!host.includes('.')) return '目标为单段主机名（可能指向内网）';
  if (PRIVATE_HOST_SUFFIX_RE.test(host) || METADATA_HOSTS.has(host)) return '目标为内网或本地主机名';
  return null;
}

/** 恒定时间比较，避免通过响应时间逐位猜测访问摘要 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 仅限制「等待响应头」阶段；响应头到达后清除计时器，正文流式传输不受影响 */
async function fetchUpstream(href, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(href, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`上游 ${Math.round(ms / 1000)} 秒内无响应`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export default {
  // ctx（ExecutionContext）用于 waitUntil：在响应已发给客户端后继续写入边缘缓存
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
      });
    }

    // v2.5：访问控制门（密码 + 爬虫拦截 + robots.txt）——在所有路由之前
    const gate = await authGate(request, url, env);
    if (gate) return gate;

    let route;
    try {
      route = resolveRoute(request, url);
    } catch (e) {
      return simplePage(400, '地址解析失败', String(e && e.message || e));
    }

    switch (route.type) {
      case 'home':     return new Response(homeHtml(route.last), { headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' } });
      case 'hook':     return new Response(HOOK_JS, { headers: { 'Content-Type': 'application/javascript;charset=UTF-8', 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' } });
      case 'redirect': return Response.redirect(new URL(route.to, url).href, 302);
      case 'notfound': return simplePage(404, '404 Not Found', '没有可代理的目标：请先通过首页访问某个网站，或使用 /https://example.com 形式。');
      case 'bad':      return simplePage(400, '400 Bad Request', route.msg);
      case 'proxy':    return handleProxy(request, route.target, ctx, env);
      default:         return simplePage(500, '内部错误', '未知路由');
    }
  },
};

/* 供 Node 单元测试导入（wrangler 运行时会忽略多余命名导出） */
export const __internals = {
  targetBlockReason, safeEqual, parseIPv4, isPrivateIPv4, isPrivateIPv6,
  hostKey, convertSetCookie, restoreCookies, seedUpstreamCookies, upstreamReferer,
  proxyUrl, rewriteUrlAttr, rewriteCSSText, rewriteRefresh, rewriteSrcdoc, mergeQuery,
  resolveRoute, homeHtml, readLastOrigin,
  SKIP_SCHEME, ASSET_RE, subCachePlan, wantsEncodingPassthrough, clientAcceptsGzip,
  isRewritableTarget, EDGE_TTL,
  // v2.6 代理方式（HOOK_JS 声明在文件尾部，用 getter 规避 TDZ）
  replaceLocationRefs, expandScheme, looksLikeHost, LOC_SUBS, redirectCanonical,
  get HOOK_JS() { return HOOK_JS; },
  // v2.5 访问控制
  authGate, authDigestOf, envPassword, forbiddenJson, authPage,
  AUTH_COOKIE, AUTH_SALT, BOT_UA_RE, ROBOTS_TXT,
};

/* ------------------------------------------------------------------ */
/* v2.5 访问控制（参考 cf-proxy-ex）：密码 + 爬虫拦截 + robots.txt        */
/* ------------------------------------------------------------------ */

/** 密码摘要缓存：同一 isolate 内重复请求不重复计算 SHA-256 */
const authDigestCache = new Map();

/** SHA-256(AUTH_SALT + 密码) 的十六进制摘要（客户端密码页用同一算法） */
async function authDigestOf(password) {
  const cached = authDigestCache.get(password);
  if (cached) return cached;
  const data = new TextEncoder().encode(AUTH_SALT + password);
  const buf = await crypto.subtle.digest('SHA-256', data);
  const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  authDigestCache.set(password, hex);
  return hex;
}

function envPassword(env) {
  const p = env && env.PASSWORD != null ? String(env.PASSWORD) : '';
  return p.trim();
}

/**
 * 访问控制门：在所有路由之前执行，让滥用流量在最优路径上被拒绝。
 * 返回 null = 放行；返回 Response = 直接拒绝。
 * 分级拒绝策略：
 *   · 导航请求（sec-fetch-dest=document 或缺失）→ 密码页；
 *   · 子资源/XHR（无凭证）→ 403 JSON，防止整页资源逐个触发密码页风暴；
 *   · 凭证有效 → 一律放行（含爬虫 UA，便于自用自动化脚本）。
 */
async function authGate(request, url, env) {
  if (url.pathname === '/robots.txt') {
    return new Response(ROBOTS_TXT, {
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': 'public, max-age=86400' },
    });
  }

  const ua = request.headers.get('user-agent') || '';
  const password = envPassword(env);

  if (!password) {
    // 密码未启用：仍拦截已知恶意爬虫（占配额主力），其余放行（向后兼容 v2.4）
    if (BOT_UA_RE.test(ua)) return forbiddenJson();
    return null;
  }

  const supplied = getCookieValue(request.headers.get('cookie'), AUTH_COOKIE);
  if (supplied && safeEqual(supplied, await authDigestOf(password))) return null; // 凭证有效

  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  const isNav = dest === 'document' || dest === '';
  if (!isNav) return forbiddenJson();
  // 已带 cookie 但错误 → 页面提示「密码错误」；无 cookie → 普通密码页
  return authPage(!!supplied);
}

function forbiddenJson() {
  return new Response(
    JSON.stringify({ error: 'unauthorized', hint: '本代理已启用访问密码，请在浏览器中先通过密码页验证。' }),
    { status: 403, headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Cache-Control': 'no-store' } },
  );
}

/** 密码输入页：浏览器端计算摘要写入 cookie 后刷新（明文密码不落 cookie） */
function authPage(wrong) {
  return new Response(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>访问验证 - Web Proxy Pro</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: linear-gradient(135deg, #f0f2f5 0%, #e8eef7 100%); }
    .card { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,0.10); text-align: center; max-width: 420px; width: 90%; box-sizing: border-box; }
    h1 { margin: 0 0 6px; color: #1a73e8; font-size: 24px; }
    .sub { margin: 0 0 22px; color: #667; font-size: 13px; }
    input[type="password"] { width: 100%; padding: 12px 16px; border: 2px solid #e1e4e8; border-radius: 10px; font-size: 16px; box-sizing: border-box; outline: none; transition: border-color .2s; }
    input[type="password"]:focus { border-color: #1a73e8; }
    button { margin-top: 14px; width: 100%; padding: 12px; background: linear-gradient(90deg,#1a73e8,#3d8bfd); color: white; border: none; border-radius: 10px; font-size: 16px; cursor: pointer; font-weight: bold; }
    button:hover { opacity: .9; }
    .err { display: none; margin-top: 12px; color: #d93025; font-size: 13px; }
    .err.show { display: block; }
    .tip { margin-top: 16px; font-size: 12px; color: #99a; line-height: 1.7; }
  </style>
</head>
<body>
  <div class="card">
    <h1>访问验证</h1>
    <p class="sub">本代理已启用访问密码，请输入后继续</p>
    <form id="authform">
      <input type="password" id="pwd" placeholder="访问密码" autocomplete="current-password" required />
      <button type="submit">验证并继续</button>
    </form>
    <div class="err${wrong ? ' show' : ''}">密码错误，请重试</div>
    <div class="tip">密码仅需输入一次，7 天内免重复验证。</div>
  </div>
  <script>
    var SALT = ${JSON.stringify(AUTH_SALT)};
    document.getElementById('authform').addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var v = document.getElementById('pwd').value;
      var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT + v));
      var hex = Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
      document.cookie = '${AUTH_COOKIE}=' + hex + '; Path=/; Max-Age=604800; SameSite=Lax';
      location.reload();
    });
  </script>
</body>
</html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' },
  });
}

/* ------------------------------------------------------------------ */
/* 路由解析：双模式 URL                                                 */
/* ------------------------------------------------------------------ */

function resolveRoute(request, url) {
  const { pathname, search } = url;

  // 首页：根路径恒定展示代理首页（v2.2 修复）。
  // 此前这里按 wp_last 把 / 重定向到最近访问的站点，导致访问过任意网站后
  // 在地址栏输入代理域名永远打不开首页，只能手动删 Cookie。
  // wp_last 仅用于首页「继续上次访问」提示与非根裸路径的服务端兜底。
  if (pathname === '/' && !search) {
    return { type: 'home', last: readLastOrigin(request) };
  }
  if (pathname === '/__wp/home') return { type: 'home', last: readLastOrigin(request) };

  // 兼容原版：/?url=example.com
  const q = url.searchParams.get('url');
  if (q) {
    let t = q.trim();
    if (!/^https?:\/\//i.test(t)) t = 'https://' + t;
    return redirectCanonical(request, t);
  }

  if (pathname === HOOK_PATH) return { type: 'hook' };
  if (pathname === '/favicon.ico' && !getCookieValue(request.headers.get('cookie'), 'wp_last')) {
    return { type: 'notfound' };
  }

  // ---- 兼容入口：/p/编码式 与 /p/原始拼接式（v2.0-v2.5 形式）----
  // GET/HEAD 统一 302 到根路径规范形式（v2.6 主入口）；POST 直通代理避免方法丢失。
  if (pathname.startsWith(PREFIX)) {
    const rest = pathname.slice(PREFIX.length);
    let raw = '';
    try { raw = decodeURIComponent(rest); } catch { raw = rest; }
    raw = expandScheme(raw);

    if (!/^https?:\/\//i.test(raw)) {
      // 原始拼接式：/p/https://example.com/a?b=c（search 在 url.search 中）
      const joined = expandScheme(rest) + search;
      if (/^https?:\/\//i.test(joined)) raw = joined;
      else return { type: 'bad', msg: '无法解析目标地址：' + raw };
    } else if (search) {
      // GET 表单提交场景：表单字段会以裸 query 附加到代理 URL 之后
      raw = mergeQuery(raw, search);
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      // 兼容入口统一 302 到根路径规范形式（v2.6 主入口），地址栏保持单一形态；
      // canon 与 raw 一致时也重定向（幂等不循环）；解析失败返回 bad。
      let canon = null;
      try { canon = new URL(raw).href; } catch { /* fallthrough */ }
      if (canon) return { type: 'redirect', to: '/' + canon };
      return { type: 'bad', msg: '无法解析目标地址：' + raw };
    }
    return { type: 'proxy', target: raw };
  }

  // ---- v2.6 主入口（cf-proxy-ex 代理方式）：/https://example.com/a?b=c 直接代理 ----
  const rest0 = expandScheme(pathname.slice(1));
  if (rest0 && /^https?:\/\//i.test(rest0)) {
    const target = rest0 + search;
    if (request.method === 'GET' || request.method === 'HEAD') {
      // 规范化 302（cf-proxy-ex #63 同款）：大写 host、缺末尾斜杠、默认端口等
      // 非规范形式统一重定向；URL.href 幂等不会循环；POST 直通防方法丢失。
      return redirectCanonical(request, target);
    }
    return { type: 'proxy', target };
  }

  // WebSocket scheme：hook 会把 ws://wss:// 映射进代理路径，这里转回 http(s)
  if (rest0 && /^wss?:\/\//i.test(rest0)) {
    const target = rest0.replace(/^wss?:\/\//i, (m) => (/^wss/i.test(m) ? 'https://' : 'http://')) + search;
    return { type: 'proxy', target };
  }

  // 无协议形式：/example.com/a → 302 补 https://（cf-proxy-ex 行为）。
  // 仅当首段「形似域名」时启用（含点 + 末段像 TLD 且非资源扩展名），
  // 避免误伤漏网的裸资源路径（/logo.png 等仍走 wp_last 兜底）。
  if (rest0 && looksLikeHost(rest0)) {
    return { type: 'redirect', to: '/https://' + rest0 + search };
  }

  // 兜底：页面漏网的裸路径（/favicon.ico、站点硬编码的相对资源等）
  // 依据 wp_last cookie 记录的最近一次目标站转发（根路径不参与，恒为首页）
  const last = readLastOrigin(request);
  if (last) return { type: 'proxy', target: last + pathname + search };
  return { type: 'notfound' };
}

/** Cloudflare URL Normalization 可能将路径中的 // 塌缩为 /（/https:/example.com），展开还原 */
function expandScheme(s) {
  return s.replace(/^(https?):\/(?!\/)/i, '$1://')
          .replace(/^(wss?):\/(?!\/)/i, '$1://');
}

/** 无协议形式是否「形似域名」：含点、末段像 TLD 且不是资源扩展名 */
const ASSET_TLD_SKIP = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'css', 'js', 'mjs', 'cjs',
  'json', 'txt', 'xml', 'map', 'html', 'htm', 'pdf', 'zip', 'gz', 'woff', 'woff2',
  'ttf', 'otf', 'eot', 'mp4', 'webm', 'mkv', 'mp3', 'ogg', 'wav', 'm4a', 'flac', 'wasm',
]);
function looksLikeHost(rest) {
  const seg = rest.split(/[/?#]/)[0].split(':')[0].split('@').pop();
  if (!seg || !seg.includes('.')) return false;
  const last = seg.slice(seg.lastIndexOf('.') + 1).toLowerCase();
  return /^[a-z]{2,}$/.test(last) && !ASSET_TLD_SKIP.has(last);
}

/**
 * GET/HEAD 请求 302 到规范形式（URL.href 归一小写 host / 默认端口 / 缺省斜杠）。
 * canon 与输入一致时直接代理（幂等无循环）；解析失败返回 bad。
 */
function redirectCanonical(request, target) {
  let canon = null;
  try { canon = new URL(target).href; } catch { /* fallthrough */ }
  if (!canon) return { type: 'bad', msg: '无法解析目标地址：' + target };
  if (canon === target) return { type: 'proxy', target };
  return { type: 'redirect', to: '/' + canon };
}

/**
 * v2.3 缓存决策：判断一个请求是否为静态子资源，返回边缘缓存与浏览器缓存策略。
 * 识别维度（任一命中即视为静态子资源）：
 *   1. 浏览器声明的 Sec-Fetch-Dest ∈ {style,script,image,font,media,...} ——
 *      能命中无扩展名的大资源（Wikipedia /w/load.php、Google ?sz= 图片等）；
 *   2. 目标 URL 带静态扩展名（ASSET_RE）—— 兼容无 Sec-Fetch-Dest 的传统客户端。
 * 页面导航（document）与 XHR/fetch（empty，无扩展名时）不缓存，避免缓存个性化内容。
 */
function subCachePlan(request, target) {
  if (request.method !== 'GET') return { edge: null, browser: false };
  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (!STATIC_DESTS.has(dest) && !ASSET_RE.test(target.pathname)) {
    return { edge: null, browser: false };
  }
  return {
    edge: {
      cacheEverything: true,
      cacheTtlByStatus: { '200-299': 14400, '300-399': 3600, 'any': 60 },
    },
    browser: true,
  };
}

/* ------------------------------------------------------------------ */
/* v2.4 提速：压缩直通判定 + 显式边缘缓存                                */
/* ------------------------------------------------------------------ */

/** 客户端能否接受 gzip 编码（现代浏览器恒为 true；裸 curl 无此头则跳过直通） */
function clientAcceptsGzip(request) {
  const ae = (request.headers.get('accept-encoding') || '').toLowerCase();
  return ae.includes('gzip');
}

/**
 * 目标 URL 是否会走服务端重写路径（HTML/CSS）——这类响应必须拿到明文，
 * 不能压缩直通。判定口径与 buildResponse 的重写分支一致：
 *   HTML：buildResponse 按 Content-Type 判定（无法在 fetch 前知晓），因此
 *         dest=document（导航）一律不直通；CSS：dest=style 或 .css 扩展名。
 */
function isRewritableTarget(request, target) {
  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (dest === 'document' || dest === 'style') return true;
  // v2.6：JS 进入重写链路（源码级 location 替换），不再压缩直通
  if (dest === 'script') return true;
  return /\.(css|js|mjs|cjs)$/i.test(target.pathname);
}

/**
 * 是否对该请求启用 gzip 压缩直通：
 *   · 客户端接受 gzip；
 *   · 目标不是 HTML/CSS 重写目标；
 *   · 非媒体类型（音视频本身已压缩，gzip 无收益）；
 *   · 浏览器声明为静态用途（script/image/font/...）或 URL 带静态扩展名 ——
 *     dest=empty 的 XHR API 无扩展名时不启用（响应类型未知，保守处理）。
 */
function wantsEncodingPassthrough(request, target) {
  if (!clientAcceptsGzip(request)) return false;
  if (isRewritableTarget(request, target)) return false;
  if (MEDIA_EXT_RE.test(target.pathname)) return false;
  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (dest === 'video' || dest === 'audio') return false;
  if (dest && STATIC_DESTS.has(dest)) return true;   // style 已被 isRewritableTarget 排除
  return ASSET_RE.test(target.pathname);
}

/**
 * 读出响应 body 的前 need 字节（魔数探测），保留原始 reader 与已超额的完整 chunk。
 * 返回 { eof, bytes, pending, reader }：
 *   - bytes：前 need 字节（不足时为实际字节数且 eof=true）;
 *   - pending：已读但超出 need 的完整 chunk 数组（保持原序）；
 *   - reader：原始 body reader（尚未读过 pending 之外的内容）。
 * 后续两条路径都基于同一份数据：
 *   - 整读缓冲：readAllFrom(reader, pending) 继续读到尾；
 *   - 流式重组：streamWithPrefix(reader, [bytes, ...pending]) 把已读字节放回流头。
 */
async function peekBodyHead(resp, need) {
  if (!resp.body) return { eof: true, bytes: new Uint8Array(0), pending: [], reader: null };
  const reader = resp.body.getReader();
  const pending = [];
  let acc = new Uint8Array(0);
  while (acc.byteLength < need) {
    const { done, value } = await reader.read();
    if (done) return { eof: true, bytes: acc, pending: [], reader: null };
    const merged = new Uint8Array(acc.byteLength + value.byteLength);
    merged.set(acc);
    merged.set(value, acc.byteLength);
    acc = merged;
  }
  const bytes = acc.subarray(0, need);
  const overflow = acc.subarray(need);
  if (overflow.byteLength) pending.push(overflow);
  return { eof: false, bytes, pending, reader };
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c.subarray(0, Math.min(c.byteLength, total - off)), off); off += c.byteLength; }
  return out;
}

/** 把已读出的 chunk（按序）放回流前面，继续接原始 reader */
function streamWithPrefix(reader, prefixes) {
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        if (i < prefixes.length) { controller.enqueue(prefixes[i++]); return; }
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        controller.enqueue(value);
      } catch (e) { controller.error(e); }
    },
    cancel() { try { reader.cancel(); } catch { /* ignore */ } },
  });
}

/** gzip 魔数 1f 8b */
function isGzipMagic(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * v2.4 压缩直通分支：对「不需要重写」的响应做自适应处理。
 * workerd/生产边缘对 content-encoding 的处理有差异：
 *   - 生产边缘显式请求 gzip 时可能透传压缩体（header 与 body 一致）；
 *   - workerd 本地会自动解压但保留失效的 content-encoding 头。
 * 读首 2 字节魔数判定：body 真压缩 → 保留编码头直通；body 已是明文 → 剥掉
 * 失效头透传明文。两种环境均下发给客户端可正确解码的响应。
 * 返回 { resp, buffer }：
 *   - 明文且声明了 Content-Length ≤ 8MB 的资源整读缓冲（buffer）——客户端响应
 *     与边缘缓存副本共用同一 buffer，避免流 tee 在部分运行时下的消费异常；
 *   - 压缩体 / 大文件 / 分块未知大小 → 纯流式透传（buffer 为 null，不入显式缓存）。
 */
async function passthroughWithEncoding(resp, headers, statusText) {
  const upstreamEnc = resp.headers.get('content-encoding');
  const upstreamCL = resp.headers.get('content-length');
  const head = await peekBodyHead(resp, 2);
  if (head.eof) {
    // 空 body：编码/长度头一并剥掉
    headers.delete('content-encoding');
    headers.delete('content-length');
    return { resp: new Response(null, { status: resp.status, statusText, headers }), buffer: null };
  }
  const compressed = isGzipMagic(head.bytes) && !!upstreamEnc;
  if (compressed) {
    // 真压缩体：保留编码头直通（content-length 为压缩后长度，与 body 一致）
    headers.set('content-encoding', upstreamEnc);
    if (upstreamCL) headers.set('content-length', upstreamCL);
    else headers.delete('content-length');
  } else {
    // 明文（上游已解压或本就未压缩）：剥掉可能失效的编码/长度头
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  const declaredCL = parseInt(upstreamCL || '', 10);
  if (!compressed && Number.isFinite(declaredCL) && declaredCL <= EDGE_CACHE_MAX_BYTES) {
    // 小资源：整读缓冲，客户端响应与缓存副本共用
    const { chunks, total } = await readAllFrom(head.reader, head.pending);
    const buffer = concatBytes([head.bytes, ...chunks], head.bytes.byteLength + total);
    return { resp: new Response(buffer, { status: resp.status, statusText, headers }), buffer };
  }
  const body = streamWithPrefix(head.reader, [head.bytes, ...head.pending]);
  return { resp: new Response(body, { status: resp.status, statusText, headers }), buffer: null };
}

/** 读到流结束（明文小资源专用，上游已声明 content-length ≤ 8MB） */
async function readAllFrom(reader, pending) {
  const chunks = pending.slice();
  let total = chunks.reduce((s, c) => s + c.byteLength, 0);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > EDGE_CACHE_MAX_BYTES * 8) throw new Error('asset too large');
  }
  return { chunks, total };
}

/**
 * 重写分支（HTML/CSS）前置：确保拿到明文 body。
 * 若上游真返回了 gzip 压缩体（生产边缘透传场景），用 DecompressionStream 解压；
 * 若 body 已被运行时解压（workerd 本地，header 失效），直接用明文流。
 */
async function ensurePlainBody(resp) {
  const enc = (resp.headers.get('content-encoding') || '').toLowerCase();
  if (!enc || !resp.body) return resp;
  // 重写路径本身有 4MB 上限且需 arrayBuffer（CSS），HTML 大页面极少走此分支
  //（真实运行时对响应已自动解压，此处仅处理「源站无视 AE 强推 gzip」的罕见情况）
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > MAX_REWRITE_BYTES * 4) throw new Error('compressed body too large to rewrite');
  }
  const raw = concatBytes(chunks, total);
  // 自适应：body 已被运行时解压（头是失效残留）→ 直接用明文
  if (enc === 'gzip' && isGzipMagic(raw)) {
    const plain = await new Response(new Response(raw).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return new Response(plain, { status: resp.status, headers: resp.headers });
  }
  return new Response(raw, { status: resp.status, headers: resp.headers });
}

/** 显式边缘缓存（Cache API）查询：命中返回缓存的最终响应副本 */
async function edgeCacheLookup(target) {
  try { return await caches.default.match(target.href); } catch { return null; }
}

/**
 * 显式边缘缓存（Cache API）写入：用 waitUntil 在响应发出后后台写入（不阻塞客户端）。
 * body 为「明文、重写完成」的最终内容（buffer 或字符串）；仅 200 资源写入，
 * 键为目标 URL（含 query）。workers.dev 生产环境上 Cache API 为 no-op，静默跳过。
 */
function edgeCacheStore(ctx, target, body, respHeaders, mime) {
  try {
    if (!ctx || typeof ctx.waitUntil !== 'function' || body == null) return;
    if (mime.startsWith('video/') || mime.startsWith('audio/')) return;
    const headers = new Headers(respHeaders);
    headers.set('Cache-Control', 'public, max-age=' + EDGE_TTL);
    headers.delete('X-Cache');
    const stored = new Response(body, { status: 200, headers });
    ctx.waitUntil(caches.default.put(target.href, stored).catch(() => {}));
  } catch { /* 缓存失败不影响主流程 */ }
}

/** 缓存命中出站：重建可变头（X-Cache: HIT），浏览器侧仍用 BROWSER_CACHE_CC */
function serveFromCache(hit, request, target) {
  const headers = new Headers(hit.headers);
  headers.set('X-Cache', 'HIT');
  headers.set('Cache-Control', BROWSER_CACHE_CC);
  if (!headers.get('Access-Control-Allow-Origin')) headers.set('Access-Control-Allow-Origin', '*');
  const status = hit.status === 200 ? 200 : hit.status;
  return new Response(hit.body, { status, statusText: hit.statusText, headers });
}

function mergeQuery(target, search) {
  const s = search.startsWith('?') ? search.slice(1) : search;
  if (!s) return target;
  return target + (target.includes('?') ? '&' : '?') + s;
}

/* ------------------------------------------------------------------ */
/* 代理主流程                                                          */
/* ------------------------------------------------------------------ */

async function handleProxy(request, targetUrlStr, ctx, env) {
  let target;
  try {
    target = new URL(targetUrlStr);
  } catch {
    return simplePage(400, '400 Bad Request', '目标地址无效：' + targetUrlStr);
  }
  if (!/^https?:$/.test(target.protocol)) {
    return simplePage(400, '400 Bad Request', '仅支持 http/https 目标');
  }
  const blocked = targetBlockReason(target, new URL(request.url).host.toLowerCase(), env);
  if (blocked) return simplePage(403, '403 目标被拒绝', blocked);

  try {
    // ---- 构造 upstream 请求头（伪装为浏览器直连） ----
    const h = new Headers();
    for (const [k, v] of request.headers.entries()) {
      const lk = k.toLowerCase();
      if (STRIP_REQ_HEADERS.has(lk)) continue;
      if (lk === 'cookie' || lk === 'referer' || lk === 'origin') continue;
      h.set(k, v);
    }
    // UA 透传：客户端真实 UA 与其他头更一致，恒定 UA 反而易被指纹识别
    h.set('User-Agent', request.headers.get('user-agent') || FALLBACK_UA);
    // Referer 保真：代理页 URL 还原为真实目标页 URL（防盗链 / 上游统计一致性）
    h.set('Referer', upstreamReferer(request, target));
    h.set('Accept-Language', request.headers.get('accept-language') || 'zh-CN,zh;q=0.9,en;q=0.8');
    // 写操作伪装 Origin 为目标站，避免上游 CSRF/CORS 校验拒绝
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      h.set('Origin', target.origin);
    }

    // Cookie 还原回注（支持父域链）+ Google 系 consent 预置
    let restored = restoreCookies(request.headers.get('cookie'), target.host);
    restored = seedUpstreamCookies(target, restored);
    if (restored) h.set('Cookie', restored);

    const init = { method: request.method, headers: h, redirect: 'manual' };
    // v2.3：静态子资源（Sec-Fetch-Dest / 扩展名双维度识别）启用边缘缓存，TTL 分层
    const plan = subCachePlan(request, target);
    if (plan.edge) init.cf = plan.edge;
    // v2.4：非重写类静态子资源请求 gzip 压缩直通（回源带宽大幅下降）
    if (plan.edge && wantsEncodingPassthrough(request, target)) {
      h.set('accept-encoding', 'gzip');
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      init.body = request.body;
      init.duplex = 'half';
    }

    // v2.4：显式 Cache API 边缘缓存——命中直接返回重写完成的最终副本，
    // 零回源 RTT、零处理开销（workers.dev 生产环境上 Cache API 为 no-op，
    // 由 cf.cacheEverything 层兜底；本地 dev 与自定义域名部署均生效）
    if (plan.edge) {
      const hit = await edgeCacheLookup(target);
      if (hit) return serveFromCache(hit, request, target);
    }

    // WebSocket 升级请求原样转发（Cloudflare Workers 支持 101 透传）
    const resp = await fetchUpstream(target.href, init, UPSTREAM_TIMEOUT_MS);
    // 仅导航请求允许更新 wp_last，避免子资源请求把兜底站点刷成第三方域
    const sfDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
    const isNav = sfDest === 'document' || sfDest === '';
    return buildResponse(resp, target, request, isNav, plan, ctx);
  } catch (err) {
    return simplePage(502, '502 代理访问出错', '无法连接目标站点：' + (err && err.message || err));
  }
}

async function buildResponse(resp, target, request, isNav, plan, ctx) {
  const headers = new Headers(resp.headers);
  for (const k of STRIP_RESP_HEADERS) headers.delete(k);
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS');
  headers.set('X-Proxy-By', 'CF-Web-Proxy-Pro/2.6');
  if (plan && plan.edge) headers.set('X-Cache', 'MISS');

  // v2.3：静态子资源不下发/转存 Cookie——防止边缘缓存把 A 用户的会话回放给 B 用户；
  // 页面与 XHR 响应仍按原有域转换逻辑转存
  if (plan && plan.browser) {
    headers.delete('set-cookie');
  } else {
    // Set-Cookie 域转换：目标站 cookie 转存到 Worker 域（按 host / 父域前缀隔离）
    try {
      const scs = typeof resp.headers.getSetCookie === 'function'
        ? resp.headers.getSetCookie()
        : (resp.headers.get('set-cookie') ? [resp.headers.get('set-cookie')] : []);
      if (scs.length) {
        headers.delete('set-cookie');
        for (const sc of scs) {
          const converted = convertSetCookie(sc, target.host);
          if (converted) headers.append('set-cookie', converted);
        }
      }
    } catch { /* ignore */ }
  }

  // WebSocket：101 响应原样返回，双向隧道由 runtime 建立
  if (resp.status === 101) {
    return new Response(resp.body, { status: 101, webSocket: resp.webSocket || null, headers });
  }

  // 重定向：Location 改写为代理 URL，防止跳转逃逸出代理
  if (resp.status >= 300 && resp.status < 400) {
    const loc = headers.get('location');
    if (loc) {
      try { headers.set('Location', proxyUrl(new URL(loc, target).href)); } catch { /* keep */ }
    }
  }

  // Refresh 头（任意状态码）重写
  const rf = headers.get('refresh');
  if (rf) headers.set('Refresh', rewriteRefresh(rf, target));

  if (resp.status >= 300 && resp.status < 400) {
    return withLastCookie(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers }), target, isNav);
  }

  // v2.3：静态子资源下发浏览器缓存头（重复访问不再逐个回源）。
  // 原样透传目标站的 private,max-age=0 会让每次翻页都重新拉取全部 JS/CSS/图片。
  if (plan && plan.browser && resp.status >= 200 && resp.status < 300) {
    headers.set('Cache-Control', BROWSER_CACHE_CC);
  }

  const ct = (headers.get('content-type') || '').toLowerCase();
  const mime = ct.split(';')[0].trim();

  // HTML：流式重写（v2.4：先确保拿到明文 body，生产边缘可能透传压缩体）
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    const plain = await ensurePlainBody(resp);
    return rewriteHTML(plain, target, headers, isNav);
  }
  // CSS：文本重写（rewriteCSS 内部自带 4MB 上限保护）
  if (mime === 'text/css' || (mime === 'text/plain' && target.pathname.endsWith('.css'))) {
    const plain = await ensurePlainBody(resp);
    return rewriteCSS(plain, target, headers, isNav, plan, ctx);
  }
  // v2.6：JS 文本进入重写链路（源码级 location 替换，参考 cf-proxy-ex）
  if (mime.endsWith('javascript') || mime === 'application/ecmascript' || mime === 'text/ecmascript') {
    const plain = await ensurePlainBody(resp);
    return rewriteJS(plain, target, headers, isNav, plan, ctx);
  }

  // 其他类型透传（图片/字体/JSON/JS/视频…）—— v2.4 自适应编码处理 + 边缘缓存
  const pass = await passthroughWithEncoding(resp, headers, resp.statusText);
  if (plan && plan.browser && pass.buffer && resp.status === 200) {
    const mime2 = (headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    edgeCacheStore(ctx, target, pass.buffer, headers, mime2);
  }
  return withLastCookie(pass.resp, target, isNav);
}

/* ------------------------------------------------------------------ */
/* HTML 流式重写                                                        */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* v2.6（参考 cf-proxy-ex）：源码级 location 替换                         */
/* ------------------------------------------------------------------ */
/*
 * window.location 的所有成员都是 [LegacyUnforgeable]，页面 JS 层面无法 hook，
 * 「location.href = 绝对地址」必然逃逸出代理。cf-proxy-ex 的解法是在服务端把
 * HTML/JS 源码中的 location 引用整体替换为一个可代理的替身 __wpLocation：
 *   - 读（href/origin/...）→ 返回真实目标 URL，站点自检逻辑拿到正确值；
 *   - 写（href / assign / replace / 整个对象赋值）→ 经 hook 端 toProxy 导航。
 * 仅替换以标识符边界出现的引用（前一个字符不能是 . / 标识符字符 / 引号），
 * 避免破坏 obj.location、字符串字面量等场景；大小写敏感，__wpLocation 自身
 * 含大写 L 不会被二次匹配。不影响我们注入的脚本（注入发生在替换之后）。
 */

function replaceLocationRefs(code) {
  if (!code) return code;
  for (let i = 0; i < LOC_SUBS.length; i++) {
    code = code.replace(LOC_SUBS[i][0], LOC_SUBS[i][1]);
  }
  return code;
}

/**
 * 读取响应体为 UTF-8 文本（上限 cap）。超限时返回已读字节重组的完整流
 * （streamWithPrefix 不丢数据），调用方回退到流式透传路径。
 */
async function readBodyText(resp, cap) {
  if (!resp.body) return { over: false, text: '' };
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > cap) return { over: true, stream: streamWithPrefix(reader, chunks) };
  }
  return { over: false, text: new TextDecoder('utf-8').decode(concatBytes(chunks, total)) };
}

async function rewriteHTML(resp, target, headers, isNav) {
  // 相对路径解析基准：目标 URL 所在目录（页面里若声明了 <base>，会被单独重写）
  const base = new URL('.', target).href;
  const inject = '<script>window.__WP_BASE__=' + JSON.stringify(target.href) + ';</script>'
               + '<script src="' + HOOK_PATH + '?v=' + HOOK_VER + '"></script>';

  const rewriter = new HTMLRewriter()
    .on('head', {
      element(el) {
        el.prepend(inject, { html: true });
      },
    })
    // <base>：指向的地址重写为代理形式，保证文档内部相对解析仍落在代理域
    .on('base', {
      element(el) {
        el.removeAttribute('integrity');
        const href = el.getAttribute('href');
        if (href) {
          try { el.setAttribute('href', proxyUrl(new URL(href, target).href)); } catch { /* keep */ }
        }
      },
    })
    // meta：删除 CSP 声明，重写 refresh 跳转
    .on('meta', {
      element(el) {
        const he = (el.getAttribute('http-equiv') || '').toLowerCase().trim();
        if (he === 'content-security-policy' || he === 'content-security-policy-report-only') {
          el.remove();
        } else if (he === 'refresh') {
          const c = el.getAttribute('content');
          if (c) el.setAttribute('content', rewriteRefresh(c, target));
        }
      },
    })
    // 带 href 的元素
    .on('a, link, area', {
      element(el) {
        el.removeAttribute('integrity');
        el.removeAttribute('crossorigin');
        el.removeAttribute('ping');
        const href = el.getAttribute('href');
        if (href) el.setAttribute('href', rewriteUrlAttr(href, base));
      },
    })
    // 带 src / srcset / poster 的元素
    .on('img, script, iframe, frame, source, video, audio, embed, track, input[type=image]', {
      element(el) {
        el.removeAttribute('integrity');
        el.removeAttribute('crossorigin');
        const src = el.getAttribute('src');
        if (src) el.setAttribute('src', rewriteUrlAttr(src, base));
        const srcset = el.getAttribute('srcset');
        if (srcset) el.setAttribute('srcset', rewriteSrcset(srcset, base));
        const poster = el.getAttribute('poster');
        if (poster) el.setAttribute('poster', rewriteUrlAttr(poster, base));
      },
    })
    .on('object', {
      element(el) {
        el.removeAttribute('integrity');
        const data = el.getAttribute('data');
        if (data) el.setAttribute('data', rewriteUrlAttr(data, base));
      },
    })
    .on('form', {
      element(el) {
        const action = el.getAttribute('action');
        if (action) el.setAttribute('action', rewriteUrlAttr(action, base));
        const fa = el.getAttribute('formaction');
        if (fa) el.setAttribute('formaction', rewriteUrlAttr(fa, base));
      },
    })
    // v2.1：button / input 的 formaction 属性（表单多提交目标）
    .on('button, input', {
      element(el) {
        const fa = el.getAttribute('formaction');
        if (fa) el.setAttribute('formaction', rewriteUrlAttr(fa, base));
      },
    })
    // v2.1：iframe srcdoc 内嵌文档中的 URL 一并重写
    .on('iframe', {
      element(el) {
        const sd = el.getAttribute('srcdoc');
        if (sd) el.setAttribute('srcdoc', rewriteSrcdoc(sd, base));
      },
    })
    // 内联 style 属性中的 url()
    .on('[style]', {
      element(el) {
        const s = el.getAttribute('style');
        if (s && /url\(/i.test(s)) el.setAttribute('style', rewriteCSSText(s, base));
      },
    })
    // <style> 块内容
    .on('style', {
      element(el) {},
      text(text) {
        if (text.lastInTextNode) return;
        // text chunk 流式拼接代价高，直接对每段做安全替换（url( 很少跨 chunk）
        text.replace(rewriteCSSChunk(text.text, base), { html: false });
      },
    });

  let src;
  if (resp.body) {
    // v2.6：小页面整体缓冲做源码级 location 替换（cf-proxy-ex 手法），
    // 大页面（>2MB）保持流式，仅做属性级重写不受影响
    const body = await readBodyText(resp, HTML_REPLACE_MAX);
    const text = body.over ? null : replaceLocationRefs(body.text);
    src = text != null
      ? new Response(text, { status: resp.status, statusText: resp.statusText, headers })
      : new Response(body.stream, { status: resp.status, statusText: resp.statusText, headers });
  } else {
    src = new Response(null, { status: resp.status, statusText: resp.statusText, headers });
  }

  return withLastCookie(rewriter.transform(src), target, isNav);
}

/* ------------------------------------------------------------------ */
/* URL 重写工具函数                                                     */
/* ------------------------------------------------------------------ */

/** 绝对 URL → 根路径代理 URL（cf-proxy-ex 形式 /https://target/…，保留 #fragment） */
function proxyUrl(abs) {
  const i = abs.indexOf('#');
  if (i >= 0) return '/' + abs.slice(0, i) + abs.slice(i);
  return '/' + abs;
}

/** HTML 属性值 → 代理 URL（相对地址先按 base 解析） */
function rewriteUrlAttr(v, base) {
  const t = v.trim();
  if (!t || SKIP_SCHEME.test(t)) return v;
  // 已经是本代理的 URL（根路径原始形式）则不再处理
  if (/^\/https?:\/\//i.test(t)) return v;
  try {
    return proxyUrl(new URL(t, base).href);
  } catch {
    return v;
  }
}

function rewriteSrcset(v, base) {
  // data:/blob: 候选内含逗号（如内联 SVG），整体不重写避免拆坏
  if (/^\s*(?:data|blob):/i.test(v)) return v;
  return v.split(',').map((seg) => {
    const s = seg.trim();
    if (!s) return '';
    const sp = s.indexOf(' ');
    const u = sp < 0 ? s : s.slice(0, sp);
    const rest = sp < 0 ? '' : s.slice(sp);
    return rewriteUrlAttr(u, base) + rest;
  }).filter(Boolean).join(', ');
}

/** iframe srcdoc 内嵌 HTML：常见 URL 属性 + 内联 CSS url() 一起重写 */
function rewriteSrcdoc(html, base) {
  return html
    .replace(/(\s(?:src|href|poster|action|data|formaction)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (m, pre, dq, sq) => {
      const v = dq !== undefined ? dq : sq;
      if (!v) return m;
      return pre + '"' + rewriteUrlAttr(v, base) + '"';
    })
    .replace(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi, (m, q, u) => {
      const t = u.trim();
      if (!t || SKIP_SCHEME.test(t)) return m;
      try { return 'url(' + (q || '"') + proxyUrl(new URL(t, base).href) + (q || '"') + ')'; } catch { return m; }
    });
}

function rewriteRefresh(content, target) {
  // 形如 "5; url=/next" 或 "5; URL='https://x/'"
  return content.replace(/url\s*=\s*(['"]?)([^'";]+)\1/i, (m, q, u) => {
    const nu = rewriteUrlAttr(u.trim(), new URL('.', target).href);
    return 'url=' + (q || '') + nu + (q || '');
  });
}

/** CSS 文本重写（url() 与 @import） */
function rewriteCSSText(cssText, cssBase) {
  return cssText
    .replace(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi, (m, q, u) => {
      const t = u.trim();
      if (!t || SKIP_SCHEME.test(t)) return m;
      let nu;
      try { nu = proxyUrl(new URL(t, cssBase).href); } catch { return m; }
      return 'url(' + (q || '"') + nu + (q || '"') + ')';
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => {
      const t = u.trim();
      if (!t || SKIP_SCHEME.test(t)) return m;
      let nu;
      try { nu = proxyUrl(new URL(t, cssBase).href); } catch { return m; }
      return '@import ' + q + nu + q;
    });
}

// <style> 文本块按 chunk 流过，只有包含完整 "url(" 闭合的 chunk 才重写，
// 跨 chunk 的极少数情况由浏览器容忍（与原样式一致）
function rewriteCSSChunk(text, base) {
  if (!text || text.indexOf('url(') === -1) return text;
  return rewriteCSSText(text, base);
}

async function rewriteCSS(resp, target, headers, isNav, plan, ctx) {
  const cssBase = target.href;
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_REWRITE_BYTES) {
    return withLastCookie(new Response(buf, { status: resp.status, headers }), target, isNav);
  }
  // v2.6：按响应头 charset 解码（gb2312/gbk 等非 UTF-8 CSS 不乱码），输出统一 utf-8
  const m = (headers.get('content-type') || '').match(/charset=([^\s;]+)/i);
  let dec = 'utf-8';
  if (m) { try { new TextDecoder(m[1].trim()); dec = m[1].trim(); } catch { /* 未知编码回退 utf-8 */ } }
  const out = rewriteCSSText(new TextDecoder(dec).decode(buf), cssBase);
  const finalResp = new Response(out, { status: resp.status, statusText: resp.statusText, headers });
  // v2.4：重写完成的 CSS 副本写入显式边缘缓存（URL 同为键，命中零重写零回源）
  if (plan && plan.browser && finalResp.status === 200) {
    edgeCacheStore(ctx, target, out, headers, 'text/css');
  }
  return withLastCookie(finalResp, target, isNav);
}

/**
 * v2.6：JS 文本重写（源码级 location 替换，参考 cf-proxy-ex）。
 * ≤4MB 整体缓冲替换后输出（重写副本进显式边缘缓存）；超限流式透传，
 * 运行时 fetch/XHR/DOM hook 仍能拦截其发起的请求。
 */
async function rewriteJS(resp, target, headers, isNav, plan, ctx) {
  let out = null;
  let streamBody = null;
  if (resp.body) {
    const body = await readBodyText(resp, JS_REPLACE_MAX);
    if (body.over) streamBody = body.stream;
    else out = replaceLocationRefs(body.text);
  } else {
    out = '';
  }
  if (out != null) {
    const finalResp = new Response(out, { status: resp.status, statusText: resp.statusText, headers });
    if (plan && plan.browser && finalResp.status === 200) {
      edgeCacheStore(ctx, target, out, headers, 'application/javascript');
    }
    return withLastCookie(finalResp, target, isNav);
  }
  return withLastCookie(new Response(streamBody, { status: resp.status, statusText: resp.statusText, headers }), target, isNav);
}

/* ------------------------------------------------------------------ */
/* 请求头伪装（v2.1）                                                   */
/* ------------------------------------------------------------------ */

/**
 * Referer 保真：客户端发来的 Referer 是代理页 URL（/p/<encoded>），
 * 还原为真实目标页 URL 传给上游；无法还原时退回目标站根路径。
 */
function upstreamReferer(request, target) {
  const r = request.headers.get('referer');
  if (r) {
    try {
      const u = new URL(r);
      // v2.6：根路径代理页 Referer（/https://target/...）
      const rest = expandScheme(u.pathname.slice(1)) + (u.search || '');
      if (/^https?:\/\//i.test(rest)) return rest;
      // 兼容旧 /p/ 编码式代理页 Referer
      if (u.pathname.startsWith(PREFIX)) {
        let legacy = u.pathname.slice(PREFIX.length) + (u.search || '');
        try { legacy = decodeURIComponent(legacy); } catch { /* 原始拼接式保持原样 */ }
        if (/^https?:\/\//i.test(legacy)) return legacy;
      }
    } catch { /* ignore */ }
  }
  return target.origin + '/';
}

/* ------------------------------------------------------------------ */
/* Cookie 域转换（v2.1：父域链 + SameSite=None）                         */
/* ------------------------------------------------------------------ */

function hostKey(host) {
  return host.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * upstream 的 Set-Cookie → 转存到 Worker 域。
 * 带 Domain 属性的域级 Cookie（如 Domain=.google.com）存到父域 key，
 * 使 consent.google.com 写入的 Cookie 在 www.google.com 请求时同样可还原。
 */
function convertSetCookie(sc, targetHost) {
  const semi = sc.indexOf(';');
  const nv = semi < 0 ? sc : sc.slice(0, semi);
  const attrs = semi < 0 ? [] : sc.slice(semi + 1).split(';');
  const eq = nv.indexOf('=');
  if (eq < 0) return null;
  const name = nv.slice(0, eq).trim();
  const value = nv.slice(eq + 1).trim();
  if (!name) return null;

  // Domain 归属：仅当 Domain 与目标 host 同域时才提升为父域 key
  let storeHost = targetHost;
  for (const a of attrs) {
    const t = a.trim();
    if (t.toLowerCase().startsWith('domain=')) {
      const d = t.slice(7).trim().replace(/^\.+/, '').toLowerCase();
      const th = targetHost.toLowerCase();
      if (d && (th === d || th.endsWith('.' + d))) storeHost = d;
      break;
    }
  }

  const out = ['wp_' + hostKey(storeHost) + '__' + name + '=' + value];
  let hasExpires = false;
  let hasMaxAge = false;
  for (const a of attrs) {
    const t = a.trim();
    if (!t) continue;
    const k = t.split('=')[0].trim().toLowerCase();
    if (k === 'domain') continue;                    // Worker 域自己的 cookie，去掉 Domain
    if (k === 'path') { out.push('Path=/'); continue; }
    if (k === 'secure') continue;                    // 统一在末尾补 Secure
    if (k === 'httponly') { out.push('HttpOnly'); continue; }
    if (k === 'samesite') continue;                  // 统一改为 None（见下）
    if (k === 'expires') { hasExpires = true; out.push(t); continue; }
    if (k === 'max-age') { hasMaxAge = true; out.push(t); continue; }
  }
  // iframe / 嵌入场景浏览器只在 SameSite=None; Secure 下收 Cookie，
  // Lax 会让 Google 登录框、YouTube 播放器等拿不到会话（无条件补齐）
  out.push('SameSite=None');
  out.push('Secure');
  if (!hasExpires && !hasMaxAge) out.push('Max-Age=86400');
  return out.join('; ');
}

/**
 * 把 Worker 域上的代理 cookie 还原为目标站 Cookie 头。
 * 先取 host 精确 key，再逐级取父域 key（www.google.com → google.com），
 * 同名 Cookie 以更精确（host 级）的为准。
 */
function restoreCookies(cookieHeader, targetHost) {
  if (!cookieHeader) return '';
  const host = targetHost.toLowerCase();
  const labels = host.split('.');
  const keys = [hostKey(host)];
  for (let i = 1; i < labels.length - 1; i++) {
    keys.push(hostKey(labels.slice(i).join('.')));
  }
  const seen = new Set();
  const out = [];
  for (const key of keys) {
    const prefix = 'wp_' + key + '__';
    for (const part of cookieHeader.split(';')) {
      const t = part.trim();
      if (!t.startsWith(prefix)) continue;
      const nv = t.slice(prefix.length);
      const eq = nv.indexOf('=');
      if (eq <= 0) continue;
      const name = nv.slice(0, eq).trim();
      if (seen.has(name)) continue;
      seen.add(name);
      out.push(nv);
    }
  }
  return out.join('; ');
}

/**
 * Google 系站点无用户 Cookie 时预置 consent Cookie，
 * 跳过 EU 同意页（consent.google.com / consent.youtube.com）跳转循环。
 */
function seedUpstreamCookies(target, restored) {
  const hn = target.hostname.toLowerCase();
  if (!GOOGLE_FAMILY_RE.test(hn)) return restored;
  const parts = restored ? restored.split(';').map((s) => s.trim()).filter(Boolean) : [];
  const has = (n) => parts.some((p) => p.toLowerCase().startsWith(n.toLowerCase() + '='));
  if (!has('CONSENT')) parts.push('CONSENT=' + CONSENT_SEEDS.CONSENT);
  if (!has('SOCS')) parts.push('SOCS=' + CONSENT_SEEDS.SOCS);
  return parts.join('; ');
}

function getCookieValue(cookieHeader, name) {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const t = part.trim();
    const eq = t.indexOf('=');
    if (eq > 0 && t.slice(0, eq).trim() === name) return t.slice(eq + 1).trim();
  }
  return null;
}

/** 读取 wp_last 记录的最近目标站 origin；仅用于首页「继续上次访问」提示与非根裸路径兜底，不参与根路径路由 */
function readLastOrigin(request) {
  const raw = getCookieValue(request.headers.get('cookie'), 'wp_last');
  if (!raw) return null;
  try {
    const origin = decodeURIComponent(raw);
    if (/^https?:\/\//i.test(origin)) return origin;
  } catch { /* ignore */ }
  return null;
}

function withLastCookie(resp, target, isNav) {
  // 仅页面导航（或无 Sec-Fetch-Dest 的传统客户端）更新 wp_last，
  // 否则 img/script/xhr 等子资源会把兜底站点刷成第三方域，裸路径回退到错误站点
  if (isNav === false) return resp;
  try {
    resp.headers.append('Set-Cookie',
      'wp_last=' + encodeURIComponent(target.origin) + '; Path=/; Max-Age=604800; SameSite=Lax');
  } catch { /* ignore */ }
  return resp;
}

/* ------------------------------------------------------------------ */
/* 页面模板                                                            */
/* ------------------------------------------------------------------ */

function simplePage(status, title, msg) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return new Response(
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>' + esc(title) + '</title>'
    + '<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f0f2f5}'
    + '.card{background:#fff;padding:40px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.08);max-width:520px;text-align:center}'
    + 'h1{color:#1a73e8;font-size:22px}p{color:#555;font-size:14px;line-height:1.6;word-break:break-all}'
    + 'a{color:#1a73e8}</style></head><body><div class="card"><h1>' + esc(title) + '</h1><p>' + esc(msg) + '</p>'
    + '<p><a href="/__wp/home">返回代理首页</a></p></div></body></html>',
    { status, headers: { 'Content-Type': 'text/html;charset=UTF-8' } },
  );
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function homeHtml(last) {
  let host = '';
  if (last) { try { host = new URL(last).host; } catch { /* ignore */ } }
  const resume = last && host
    ? '\n    <a class="resume" href="/' + last + '">继续上次访问：' + escHtml(host) + ' →</a>'
    : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Web Proxy Pro - 复杂网页增强代理</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: linear-gradient(135deg, #f0f2f5 0%, #e8eef7 100%); }
    .container { background: white; padding: 40px; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,0.10); text-align: center; max-width: 560px; width: 90%; }
    h1 { margin: 0 0 8px; color: #1a73e8; font-size: 26px; }
    .sub { margin: 0 0 24px; color: #667; font-size: 13px; }
    input[type="text"] { width: 100%; padding: 12px 16px; border: 2px solid #e1e4e8; border-radius: 10px; font-size: 16px; box-sizing: border-box; outline: none; transition: border-color .2s; }
    input[type="text"]:focus { border-color: #1a73e8; }
    button { margin-top: 16px; width: 100%; padding: 12px; background: linear-gradient(90deg,#1a73e8,#3d8bfd); color: white; border: none; border-radius: 10px; font-size: 16px; cursor: pointer; font-weight: bold; transition: opacity .2s; }
    button:hover { opacity: .9; }
    .quick { margin-top: 12px; font-size: 12.5px; color: #556; }
    .quick a { color: #1a73e8; text-decoration: none; margin: 0 6px; }
    .quick a:hover { text-decoration: underline; }
    .feat { margin-top: 22px; text-align: left; background: #f6f9ff; border-radius: 10px; padding: 14px 18px; font-size: 12.5px; color: #445; line-height: 1.9; }
    .resume { display: block; margin-top: 14px; padding: 10px 14px; background: #fff7e6; border: 1px solid #ffe1a8; border-radius: 8px; color: #8a6d3b; font-size: 13px; text-decoration: none; }
    .resume:hover { background: #fff1d6; }
    .tip { margin-top: 14px; font-size: 12px; color: #99a; line-height: 1.7; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Web Proxy Pro</h1>
    <p class="sub">基于 Cloudflare Workers 的复杂网页增强代理 v2.6（cf-proxy-ex 式代理 + 边缘缓存 + 防滥用）</p>
    <form onsubmit="go(event)">
      <input type="text" id="target" placeholder="输入网址，例如: wikipedia.org" required />
      <button type="submit">立即访问</button>
    </form>
    <div class="quick">快捷访问：<a href="/https://en.wikipedia.org/wiki/Cloudflare">Wikipedia</a> | <a href="/https://github.com/">GitHub</a> | <a href="/https://www.google.com/">Google</a> | <a href="/https://duckduckgo.com/">DuckDuckGo</a></div>${resume}
    <div class="feat">
      <b>增强能力</b><br>
      - 任意网址前加域名即可访问：https://本域名/https://目标站（cf-proxy-ex 代理方式）<br>
      - HTML/CSS 全量 URL 重写 + location 替身（JS 跳转永不逃逸）<br>
      - JS Hook：fetch / XHR / 动态跳转 / MutationObserver 动态重写自动走代理<br>
      - Cookie 父域转换（Google/YouTube 登录态可保持）+ Consent 预置跳过同意墙<br>
      - WebSocket / EventSource / Beacon 转发 + 三层边缘缓存 + 防滥用体系
    </div>
    <div class="tip">
      提示：请勿通过本代理登录涉及敏感信息的账号。<br>
      Google / YouTube / Wikipedia 等大型站点受目标站反爬策略影响，
      可能出现验证码或限流（详见 README「站点兼容性说明」）。
    </div>
  </div>
  <script>
    function go(e) {
      e.preventDefault();
      var val = document.getElementById('target').value.trim();
      if (!val) return;
      /* cf-proxy-ex 用法：在任意网址前加上本代理域名 */
      window.location.href = window.location.origin + '/' + val;
    }
  </script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* 客户端 Hook 脚本（注入到每个代理页面）                                  */
/* ------------------------------------------------------------------ */
/*
 * 重要说明：window.location 的 href / origin / assign / replace / reload 等成员
 * 是 [LegacyUnforgeable]——定义在 location 实例上且 configurable:false，
 * 任何 JS 都无法替换或拦截。v2.6 起采用 cf-proxy-ex 的两层方案彻底解决：
 *   0) 服务端源码级替换（见 LOC_SUBS）：HTML/JS 源码中的 location 引用先替换为
 *      __wpLocation 替身（本脚本定义：读返回真实目标 URL、写经 toProxy 导航），
 *      「location.href = 绝对地址」不再逃逸；
 *   1) document.URL / documentURI / baseURI 伪装为目标 URL（这三个可配置）；
 *   2) 全局 click 捕获：未重写的绝对链接 preventDefault 后经 toProxy 导航；
 *   3) toProxy 对本代理域的裸路径按当前页面目标站（BASE）兜底，多标签下也不受干扰。
 * 极少数绕过替换的引用（如 win.location 跨 realm 取原生 location）仍可能逃逸，
 * 此时依赖站点本身使用相对路径/原生 <a> 导航。
 */

const HOOK_JS = `
(function () {
  'use strict';
  var BASE = window.__WP_BASE__;
  if (!BASE) return;
  var TARGET = new URL(BASE);
  var TARGET_ORIGIN = TARGET.origin;
  var ORIGIN = location.origin;
  var SKIP = /^(data:|blob:|javascript:|mailto:|about:|tel:|sms:|urn:|#)/i;
  /* v2.6：根路径代理形式（cf-proxy-ex 代理方式 /https://target/...） */
  var PROXYED_RE = /^\\/https?:\\/\\//i;

  function enc(abs) {
    var i = abs.indexOf('#');
    if (i >= 0) return '/' + abs.slice(0, i) + abs.slice(i);
    return '/' + abs;
  }

  /* 裸路径兜底：worker 域上的非代理路径一律按当前页面的目标站（BASE origin）解析。
     v2.2：不再读取 wp_last——多标签场景下其他标签页会把 wp_last 刷成别的站点；
     服务端路由的兜底仍使用 wp_last */
  function bareToProxy(path) {
    return enc(TARGET_ORIGIN + path);
  }

  function toProxy(u, base) {
    try {
      if (u == null) return u;
      if (u instanceof URL) u = u.href;
      u = String(u);
      var t = u.trim();
      if (!t || SKIP.test(t)) return u;
      /* WebSocket scheme → http(s)（代理路径里不带 ws 字面量） */
      if (/^ws(s?):\\/\\//i.test(t)) t = t.replace(/^ws(s?):\\/\\//i, function (m, s) { return s ? 'https://' : 'http://'; });
      /* 已是根路径代理形式则幂等返回（防二次编码/重复前缀） */
      if (PROXYED_RE.test(t)) return t;
      var abs = new URL(t, base || BASE).href;
      var ur = new URL(abs);
      if (ur.origin === ORIGIN) {
        /* 本代理域：/https:// 后面是完整目标 URL 则视为已代理，
           否则视为裸路径按当前页面目标站兜底 */
        if (PROXYED_RE.test(ur.pathname)) return abs;
        return bareToProxy(ur.pathname + ur.search + ur.hash);
      }
      return enc(abs);
    } catch (e) { return u; }
  }

  function toSrcset(v) {
    /* data:/blob: 候选内含逗号（内联 SVG 等），整体不处理 */
    if (/^\\s*(data|blob):/i.test(v)) return v;
    return v.split(',').map(function (seg) {
      var s = seg.trim();
      if (!s) return '';
      var sp = s.indexOf(' ');
      var u = sp < 0 ? s : s.slice(0, sp);
      var rest = sp < 0 ? '' : s.slice(sp);
      return toProxy(u) + rest;
    }).filter(function (x) { return x; }).join(', ');
  }

  /* ---- fetch ---- */
  try {
    var of_ = window.fetch;
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) input = toProxy(String(input));
        else if (input && input.url) input = new Request(toProxy(input.url), input);
      } catch (e) {}
      return of_.call(this, input, init);
    };
  } catch (e) {}

  /* ---- XMLHttpRequest ---- */
  try {
    var oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      var rest = Array.prototype.slice.call(arguments, 2);
      return oo.apply(this, [m, toProxy(u)].concat(rest));
    };
  } catch (e) {}

  /* ---- window.open ---- */
  try {
    var owo = window.open;
    window.open = function (u) {
      var rest = Array.prototype.slice.call(arguments, 1);
      return owo.apply(this, [u == null ? u : toProxy(u)].concat(rest));
    };
  } catch (e) {}

  /* ---- setAttribute（保存原生引用供 MutationObserver 使用） ---- */
  var osa = null;
  try {
    osa = Element.prototype.setAttribute;
    var REWRITE_ATTRS = /^(src|href|action|formaction|poster|data)$/i;
    Element.prototype.setAttribute = function (n, v) {
      try {
        if (typeof v === 'string') {
          var name = String(n).toLowerCase();
          if (REWRITE_ATTRS.test(name)) v = toProxy(v);
          else if (name === 'srcset' || name === 'imagesrcset') v = toSrcset(v);
        }
      } catch (e) {}
      return osa.call(this, n, v);
    };
  } catch (e) {}

  /* ---- DOM 反射属性（el.src = x 等不走 setAttribute） ---- */
  function hookProp(ctor, prop) {
    try {
      var d = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
      if (!d || !d.set || !d.configurable) return;
      Object.defineProperty(ctor.prototype, prop, {
        get: d.get,
        set: function (v) { return d.set.call(this, typeof v === 'string' ? toProxy(v) : v); },
        configurable: true, enumerable: d.enumerable,
      });
    } catch (e) {}
  }
  [HTMLScriptElement, HTMLImageElement, HTMLIFrameElement, HTMLMediaElement,
   HTMLSourceElement, HTMLTrackElement, HTMLFormElement, HTMLAnchorElement,
   HTMLLinkElement, HTMLAreaElement, HTMLObjectElement, HTMLEmbedElement
  ].forEach(function (ctor) {
    if (!ctor) return;
    ['src', 'href', 'action', 'poster', 'data', 'srcset'].forEach(function (p) { hookProp(ctor, p); });
  });

  /* ---- MutationObserver：动态插入节点与属性修改的 URL 重写（cf-proxy-ex 手法） ----
     innerHTML / insertAdjacentHTML 解析产生的属性不经过 setAttribute hook，
     这里按 DOM 变更补一轮重写，并剥离动态加入的 integrity / crossorigin（SRI 必败） */
  try {
    var MO_ATTR = /^(src|href|action|formaction|poster|data)$/i;
    function moEl(el) {
      try {
        if (!(el instanceof HTMLElement)) return;
        if (el.hasAttribute('integrity')) el.removeAttribute('integrity');
        if (el.hasAttribute('crossorigin')) el.removeAttribute('crossorigin');
        /* 快照属性列表，避免遍历时写属性触发自身循环 */
        var list = [];
        for (var i = 0; i < el.attributes.length; i++) list.push(el.attributes[i].name);
        for (var j = 0; j < list.length; j++) {
          var name = list[j].toLowerCase();
          var isSet = name === 'srcset' || name === 'imagesrcset';
          if (!MO_ATTR.test(name) && !isSet) continue;
          var raw = el.getAttribute(name);
          var nv = isSet ? toSrcset(raw) : toProxy(raw);
          if (nv && nv !== raw) osa.call(el, name, nv);
        }
      } catch (e) {}
    }
    function moTree(node, seen) {
      if (!node || node.nodeType !== 1) return;
      if (!seen.has(node)) { seen.add(node); moEl(node); }
      if (!node.getElementsByTagName) return;
      var kids = node.getElementsByTagName('*');
      for (var i = 0; i < kids.length; i++) {
        if (!seen.has(kids[i])) { seen.add(kids[i]); moEl(kids[i]); }
      }
    }
    var mo = new MutationObserver(function (muts) {
      try {
        var seen = new Set();
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === 'childList') {
            for (var j = 0; j < m.addedNodes.length; j++) moTree(m.addedNodes[j], seen);
          } else if (m.type === 'attributes' && !seen.has(m.target)) {
            seen.add(m.target); moEl(m.target);
          }
        }
      } catch (e) {}
    });
    mo.observe(document.documentElement || document, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['src', 'href', 'action', 'formaction', 'srcset', 'imagesrcset', 'poster', 'data', 'integrity', 'crossorigin'],
    });
  } catch (e) {}

  /* ---- script 加载失败重试（cf-proxy-ex 手法） ----
     integrity/CSP/地址漂移导致的 <script src> 失败：去 integrity、按代理地址重挂一次 */
  try {
    window.addEventListener('error', function (ev) {
      try {
        var el = ev.target || ev.srcElement;
        if (!el || el.tagName !== 'SCRIPT' || !el.getAttribute('src')) return;
        if (el.__wpRetried) return;
        el.__wpRetried = true;
        if (el.hasAttribute('integrity')) el.removeAttribute('integrity');
        var fixed = toProxy(el.getAttribute('src'));
        if (!fixed || fixed === el.getAttribute('src')) return;
        var s = document.createElement('script');
        s.src = fixed;
        s.async = el.async; s.defer = el.defer;
        s.__wpRetried = true;
        (document.head || document.documentElement).appendChild(s);
      } catch (e) {}
    }, true);
  } catch (e) {}

  /* ---- WebSocket 转发 ---- */
  try {
    var OWS = window.WebSocket;
    function PWS(url, protocols) {
      var mapped = toProxy(url);
      var absUrl = new URL(mapped, ORIGIN).href;
      return new OWS(absUrl.replace(/^http/, 'ws'), protocols);
    }
    PWS.prototype = OWS.prototype;
    PWS.CONNECTING = OWS.CONNECTING; PWS.OPEN = OWS.OPEN;
    PWS.CLOSING = OWS.CLOSING; PWS.CLOSED = OWS.CLOSED;
    window.WebSocket = PWS;
  } catch (e) {}

  /* ---- EventSource（SSE）转发 ---- */
  try {
    var OES = window.EventSource;
    if (OES) {
      var PES = function (url, cfg) { return new OES(toProxy(url), cfg); };
      PES.prototype = OES.prototype;
      ['CONNECTING', 'OPEN', 'CLOSED'].forEach(function (k) { try { PES[k] = OES[k]; } catch (e) {} });
      window.EventSource = PES;
    }
  } catch (e) {}

  /* ---- navigator.sendBeacon ---- */
  try {
    if (navigator.sendBeacon) {
      var osb = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (u, d) {
        try { u = toProxy(u); } catch (e) {}
        return osb(u, d);
      };
    }
  } catch (e) {}

  /* ---- __wpLocation：location 的可代理替身（cf-proxy-ex 的 ProxyLocation 手法） ----
     服务端已把源码中的 window.location / document.location / location.href /
     location.replace( / location.assign( / location= 替换为 __wpLocation 引用：
     读 → 返回真实目标 URL（站点自检拿到正确值），写 → 经 toProxy 导航不逃逸 */
  function makeProxyLocation(real) {
    var PL = {};
    function nav(mut) {
      try {
        var u = new URL(BASE);
        mut(u);
        real.href = toProxy(u.href);
      } catch (e) {}
    }
    function def(prop, getV, setV) {
      try {
        Object.defineProperty(PL, prop, {
          get: function () { try { return getV(new URL(BASE)); } catch (e) { return ''; } },
          set: setV ? function (v) { nav(function (u) { setV(u, v); }); } : function () {},
          configurable: true, enumerable: true,
        });
      } catch (e) {}
    }
    def('origin', function (u) { return u.origin; }, null);
    def('protocol', function (u) { return u.protocol; }, function (u, v) { u.protocol = v; });
    def('host', function (u) { return u.host; }, function (u, v) { u.host = v; });
    def('hostname', function (u) { return u.hostname; }, function (u, v) { u.hostname = v; });
    def('port', function (u) { return u.port; }, function (u, v) { u.port = v; });
    def('pathname', function (u) { return u.pathname; }, function (u, v) { u.pathname = v; });
    def('search', function (u) { return u.search; }, function (u, v) { u.search = v; });
    def('hash', function (u) { return u.hash; }, function (u, v) { u.hash = v; });
    try {
      Object.defineProperty(PL, 'href', {
        get: function () { return BASE; },
        set: function (v) { try { real.href = toProxy(v); } catch (e) {} },
        configurable: true, enumerable: true,
      });
    } catch (e) {}
    PL.reload = function () { try { real.reload(); } catch (e) {} };
    PL.replace = function (u) { try { real.replace(toProxy(u)); } catch (e) {} };
    PL.assign = function (u) { try { real.assign(toProxy(u)); } catch (e) {} };
    PL.toString = function () { return BASE; };
    PL.valueOf = function () { return BASE; };
    return PL;
  }
  function defLocation(obj, real) {
    try {
      Object.defineProperty(obj, '__wpLocation', {
        get: function () { return makeProxyLocation(real); },
        set: function (v) { try { real.href = toProxy(v); } catch (e) {} },
        configurable: true,
      });
    } catch (e) {}
  }
  defLocation(window, window.location);
  defLocation(document, window.location);

  /* ---- 全局 click 捕获：拦截未重写的绝对链接，防止导航逃逸出代理 ---- */
  try {
    document.addEventListener('click', function (ev) {
      try {
        if (ev.defaultPrevented || ev.button !== 0) return;
        var el = ev.target;
        var a = el && el.closest ? el.closest('a[href]') : null;
        if (!a) return;
        var href = a.getAttribute('href');
        if (!href) return;
        var t = href.trim();
        if (!t || SKIP.test(t) || PROXYED_RE.test(t)) return;
        var abs = new URL(t, BASE);
        if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
        ev.preventDefault();
        ev.stopPropagation();
        location.assign(toProxy(abs.href));
      } catch (e) {}
    }, true);
  } catch (e) {}

  /* ---- history.pushState / replaceState（SPA 路由） ----
     同时 hook 实例属性与 History.prototype；另对后插入的同源 iframe 的
     realm 也打补丁——iframe 全局里能拿到未 hook 的原生函数
     （History.prototype.pushState.call(parent.history, ...) 绕过实例属性） */
  function hookRealm(win) {
    try {
      if (!win || !win.History || win.__WP_REALM_HOOKED__) return;
      win.__WP_REALM_HOOKED__ = true;
      ['pushState', 'replaceState'].forEach(function (m) {
        var raw = win.History.prototype[m];
        if (typeof raw !== 'function') return;
        var wrapped = function (s, t, u) {
          try { if (u != null) u = toProxy(u); } catch (e) {}
          return raw.call(this, s, t, u);
        };
        try {
          Object.defineProperty(win.History.prototype, m, {
            value: wrapped, writable: true, configurable: true,
          });
        } catch (e) {}
      });
    } catch (e) { /* 跨域 iframe 访问会抛异常，忽略 */ }
  }
  hookRealm(window);

  /* 同步补丁：createElement('iframe') 时立即 hook 新 realm（about:blank 阶段），
     抵抗站点在同一任务内创建 iframe 并抓走原生函数的竞态；
     innerHTML/cloneNode 创建的 iframe 由 MutationObserver 与周期扫描兜底 */
  try {
    var oce = document.createElement.bind(document);
    document.createElement = function (tag, opts) {
      var el = oce(tag, opts);
      try {
        if (el && String(tag).toLowerCase() === 'iframe') {
          hookRealm(el.contentWindow);
          el.addEventListener('load', function () { hookRealm(this.contentWindow); });
        }
      } catch (e) {}
      return el;
    };
  } catch (e) {}
  /* 前 3 秒周期扫描全部 iframe，补齐漏网的 realm */
  try {
    var sweeps = 0;
    var sweepTimer = setInterval(function () {
      try {
        var fs = document.getElementsByTagName('iframe');
        for (var i = 0; i < fs.length; i++) hookRealm(fs[i].contentWindow);
      } catch (e) {}
      if (++sweeps >= 60) clearInterval(sweepTimer);
    }, 50);
  } catch (e) {}
  try {
    var realmMo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var nodes = muts[i].addedNodes;
        for (var j = 0; j < nodes.length; j++) {
          var n = nodes[j];
          if (n && n.nodeType === 1 && n.tagName === 'IFRAME') {
            try { hookRealm(n.contentWindow); } catch (e) {}
            try {
              n.addEventListener('load', function () { hookRealm(this.contentWindow); });
            } catch (e) {}
          }
        }
      }
    });
    realmMo.observe(document.documentElement || document, { childList: true, subtree: true });
  } catch (e) {}

  /* ---- document.URL / documentURI / baseURI 伪装为目标 URL ----
     baseURI 可能是实例自有属性，prototype 与实例双层覆盖 */
  try {
    ['URL', 'documentURI', 'baseURI'].forEach(function (p) {
      var d = Object.getOwnPropertyDescriptor(Document.prototype, p);
      if (d && d.get && d.configurable) {
        Object.defineProperty(Document.prototype, p, {
          get: function () { return BASE; }, configurable: true,
        });
      }
      try {
        Object.defineProperty(document, p, {
          get: function () { return BASE; }, configurable: true, enumerable: true,
        });
      } catch (e) {}
    });
  } catch (e) {}

  /* ---- document.cookie 域转换 ---- */
  try {
    var HOSTKEY = new URL(BASE).host.replace(/[^a-zA-Z0-9]/g, '-');
    var PFX = 'wp_' + HOSTKEY + '__';
    var dcd = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    Object.defineProperty(document, 'cookie', {
      get: function () {
        var all = dcd.get.call(document) || '';
        return all.split(';').map(function (c) { return c.trim(); })
          .filter(function (c) { return c.indexOf(PFX) === 0; })
          .map(function (c) { return c.slice(PFX.length); }).join('; ');
      },
      set: function (v) {
        try {
          var parts = String(v).split(';');
          var nv = parts[0] || '';
          var eq = nv.indexOf('=');
          if (eq < 0) return;
          var name = nv.slice(0, eq).trim();
          var val = nv.slice(eq + 1).trim();
          var keep = [];
          for (var i = 1; i < parts.length; i++) {
            var t = parts[i].trim();
            if (!t) continue;
            var k = t.split('=')[0].trim().toLowerCase();
            if (k === 'domain' || k === 'path' || k === 'secure' || k === 'samesite') continue;
            if (k === 'expires' || k === 'max-age') keep.push(t);
          }
          dcd.set.call(document, PFX + name + '=' + val + (keep.length ? '; ' + keep.join('; ') : ''));
        } catch (e) {}
      },
      configurable: true, enumerable: true,
    });
  } catch (e) {}

  /* ---- 禁用站点自己的 Service Worker（防止劫持代理流量） ---- */
  try {
    if (navigator.serviceWorker) {
      var sw = navigator.serviceWorker;
      sw.register = function () {
        return Promise.reject(new DOMException('ServiceWorker disabled inside proxy', 'SecurityError'));
      };
      try {
        if (sw.getRegistration) sw.getRegistration = function () { return Promise.resolve(undefined); };
      } catch (e) {}
      try {
        if (sw.getRegistrations) {
          sw.getRegistrations().then(function (rs) {
            rs.forEach(function (r) { try { r.unregister(); } catch (e) {} });
          }).catch(function () {});
        }
      } catch (e) {}
    }
  } catch (e) {}
})();
`;
