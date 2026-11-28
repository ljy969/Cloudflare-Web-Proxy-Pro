/**
 * Cloudflare Web Proxy — Pro 版（复杂网页增强）
 *
 * 相比原版的增强：
 *  1. 双模式 URL：入口兼容 /p/原始网址 与 /p/编码网址，重写输出统一为编码式
 *  2. HTML 流式重写（HTMLRewriter）：所有资源属性（a/img/link/script/iframe/
 *     source/video/audio/embed/object/track/form/base/meta refresh/srcset/style 内联）
 *     统一重写为代理 URL；自动删除 integrity / crossorigin / CSP（含 meta 形式）
 *  3. CSS 重写：url() 与 @import 全部重写
 *  4. 客户端 JS Hook 注入：fetch / XMLHttpRequest / Location / window.open /
 *     setAttribute / DOM 反射属性 / WebSocket / history.pushState / document.cookie
 *     全部动态请求自动走代理（SPA 兼容）
 *  5. Cookie 域转换：目标站 Cookie 转存到 Worker 域（按 host 前缀隔离），请求时还原回注
 *  6. 重定向重写：3xx Location 改写为代理 URL，跳转永不逃逸出代理
 *  7. Referer / Origin 伪装 + Sec-Fetch-* 头清理，绕过基础防盗链与 WAF 探测
 *  8. WebSocket 转发：wss:// 经代理建立双向隧道
 *  9. 兜底代理：页面漏网的裸路径请求，按 wp_last cookie 记录的最近目标站自动转发
 */

const PREFIX = '/p/';            // 代理路径前缀
const HOOK_PATH = '/__wp/hook.js';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
]);
// upstream 响应中需要删除的头（防止浏览器侧拦截代理页面）
const STRIP_RESP_HEADERS = [
  'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'clear-site-data',
  'report-to', 'content-encoding', 'content-length',
];
const MAX_REWRITE_BYTES = 4 * 1024 * 1024; // 超过 4MB 的 HTML/CSS 不做重写，直接透传

export default {
  async fetch(request) {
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

    let route;
    try {
      route = resolveRoute(request, url);
    } catch (e) {
      return simplePage(400, '地址解析失败', String(e && e.message || e));
    }

    switch (route.type) {
      case 'home':     return new Response(homeHtml(), { headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' } });
      case 'hook':     return new Response(HOOK_JS, { headers: { 'Content-Type': 'application/javascript;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });
      case 'redirect': return Response.redirect(new URL(route.to, url).href, 302);
      case 'notfound': return simplePage(404, '404 Not Found', '没有可代理的目标：请先通过首页访问某个网站，或使用 /p/https://example.com 形式。');
      case 'bad':      return simplePage(400, '400 Bad Request', route.msg);
      case 'proxy':    return handleProxy(request, route.target);
      default:         return simplePage(500, '内部错误', '未知路由');
    }
  },
};

/* ------------------------------------------------------------------ */
/* 路由解析：双模式 URL                                                 */
/* ------------------------------------------------------------------ */

function resolveRoute(request, url) {
  const { pathname, search } = url;

  // 首页（无任何目标参数时）
  if (pathname === '/' && !search) return { type: 'home' };

  // 兼容原版：/?url=example.com
  const q = url.searchParams.get('url');
  if (q) {
    let t = q.trim();
    if (!/^https?:\/\//i.test(t)) t = 'https://' + t;
    return { type: 'redirect', to: PREFIX + encodeURIComponent(t) };
  }

  if (pathname === HOOK_PATH) return { type: 'hook' };
  if (pathname === '/favicon.ico' && !getCookieValue(request.headers.get('cookie'), 'wp_last')) {
    return { type: 'notfound' };
  }

  if (pathname.startsWith(PREFIX)) {
    const rest = pathname.slice(PREFIX.length);
    let raw = '';
    try { raw = decodeURIComponent(rest); } catch { raw = rest; }

    // WebSocket scheme：hook 会把 ws://wss:// 编码进代理 URL，这里转回 http(s)
    raw = raw.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');

    if (!/^https?:\/\//i.test(raw)) {
      // 原始拼接式：/p/https://example.com/a?b=c（search 在 url.search 中）
      const joined = rest + search;
      if (/^https?:\/\//i.test(joined)) raw = joined;
      else return { type: 'bad', msg: '无法解析目标地址：' + raw };
    } else if (search) {
      // GET 表单提交场景：表单字段会以裸 query 附加到代理 URL 之后
      raw = mergeQuery(raw, search);
    }
    return { type: 'proxy', target: raw };
  }

  // 兼容原版旧式路径：/https://example.com/a
  const legacy = pathname.slice(1) + search;
  if (/^https?:\/\//i.test(legacy)) {
    return { type: 'redirect', to: PREFIX + encodeURIComponent(legacy) };
  }

  // 兜底：页面漏网的裸路径（/favicon.ico、站点硬编码的相对资源等）
  // 依据 wp_last cookie 记录的最近一次目标站转发
  const last = getCookieValue(request.headers.get('cookie'), 'wp_last');
  if (last) {
    try {
      const origin = decodeURIComponent(last);
      return { type: 'proxy', target: origin + pathname + search };
    } catch { /* fallthrough */ }
  }
  return { type: 'notfound' };
}

function mergeQuery(target, search) {
  const s = search.startsWith('?') ? search.slice(1) : search;
  if (!s) return target;
  return target + (target.includes('?') ? '&' : '?') + s;
}

/* ------------------------------------------------------------------ */
/* 代理主流程                                                          */
/* ------------------------------------------------------------------ */

async function handleProxy(request, targetUrlStr) {
  let target;
  try {
    target = new URL(targetUrlStr);
  } catch {
    return simplePage(400, '400 Bad Request', '目标地址无效：' + targetUrlStr);
  }
  if (!/^https?:$/.test(target.protocol)) {
    return simplePage(400, '400 Bad Request', '仅支持 http/https 目标');
  }

  try {
    // ---- 构造 upstream 请求头（伪装为浏览器直连） ----
    const h = new Headers();
    for (const [k, v] of request.headers.entries()) {
      const lk = k.toLowerCase();
      if (STRIP_REQ_HEADERS.has(lk)) continue;
      if (lk === 'cookie' || lk === 'referer' || lk === 'origin') continue;
      h.set(k, v);
    }
    h.set('User-Agent', UA);
    h.set('Referer', target.origin + '/');
    h.set('Accept-Language', request.headers.get('accept-language') || 'zh-CN,zh;q=0.9,en;q=0.8');

    // Cookie 还原回注：把 Worker 域上按 host 前缀隔离的 cookie 还原成目标站形式
    const restored = restoreCookies(request.headers.get('cookie'), target.host);
    if (restored) h.set('Cookie', restored);

    const init = { method: request.method, headers: h, redirect: 'manual' };
    if (!['GET', 'HEAD'].includes(request.method)) {
      init.body = request.body;
      init.duplex = 'half';
    }

    // WebSocket 升级请求原样转发（Cloudflare Workers 支持 101 透传）
    const resp = await fetch(target.href, init);
    return buildResponse(resp, target, request);
  } catch (err) {
    return simplePage(502, '502 代理访问出错', '无法连接目标站点：' + (err && err.message || err));
  }
}

function buildResponse(resp, target, request) {
  const headers = new Headers(resp.headers);
  for (const k of STRIP_RESP_HEADERS) headers.delete(k);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS');
  headers.set('X-Proxy-By', 'CF-Web-Proxy-Pro/2.0');

  // Set-Cookie 域转换：目标站 cookie 转存到 Worker 域（按 host 前缀隔离）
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
    const rf = headers.get('refresh');
    if (rf) headers.set('Refresh', rewriteRefresh(rf, target));
    return withLastCookie(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers }), target);
  }

  const ct = (headers.get('content-type') || '').toLowerCase();
  const mime = ct.split(';')[0].trim();

  // HTML：流式重写
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return rewriteHTML(resp, target, headers);
  }
  // CSS：文本重写
  const len = Number(headers.get('x-content-length') || resp.headers.get('content-length') || 0);
  if (mime === 'text/css' || (mime === 'text/plain' && target.pathname.endsWith('.css'))) {
    if (len <= MAX_REWRITE_BYTES) return rewriteCSS(resp, target, headers);
  }

  // 其他类型透传（图片/字体/JSON/JS/视频…）
  return withLastCookie(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers }), target);
}

/* ------------------------------------------------------------------ */
/* HTML 流式重写                                                        */
/* ------------------------------------------------------------------ */

function rewriteHTML(resp, target, headers) {
  // 相对路径解析基准：目标 URL 所在目录（页面里若声明了 <base>，会被单独重写）
  const base = new URL('.', target).href;
  const inject = '<script>window.__WP_BASE__=' + JSON.stringify(target.href) + ';</script>'
               + '<script src="' + HOOK_PATH + '"></script>';

  const rewriter = new HTMLRewriter()
    .on('head', {
      element(el) {
        el.prepend(inject, { html: true });
      },
    })
    // <base>：指向的地址重写为代理形式，保证 document.baseURI 指向代理 URL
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

  return withLastCookie(rewriter.transform(new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers })), target);
}

/* ------------------------------------------------------------------ */
/* URL 重写工具函数                                                     */
/* ------------------------------------------------------------------ */

/** 绝对 URL → 编码式代理 URL（保留 #fragment） */
function proxyUrl(abs) {
  const i = abs.indexOf('#');
  if (i >= 0) return PREFIX + encodeURIComponent(abs.slice(0, i)) + abs.slice(i);
  return PREFIX + encodeURIComponent(abs);
}

/** HTML 属性值 → 代理 URL（相对地址先按 base 解析） */
function rewriteUrlAttr(v, base) {
  const t = v.trim();
  if (!t || SKIP_SCHEME.test(t)) return v;
  // 已经是本代理的 URL 则不再处理
  if (t.startsWith(PREFIX) || t.includes('/' + PREFIX)) return v;
  try {
    return proxyUrl(new URL(t, base).href);
  } catch {
    return v;
  }
}

function rewriteSrcset(v, base) {
  return v.split(',').map((seg) => {
    const s = seg.trim();
    if (!s) return '';
    const sp = s.indexOf(' ');
    const u = sp < 0 ? s : s.slice(0, sp);
    const rest = sp < 0 ? '' : s.slice(sp);
    return rewriteUrlAttr(u, base) + rest;
  }).filter(Boolean).join(', ');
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

async function rewriteCSS(resp, target, headers) {
  const cssBase = target.href;
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_REWRITE_BYTES) {
    return withLastCookie(new Response(buf, { status: resp.status, headers }), target);
  }
  const out = rewriteCSSText(new TextDecoder('utf-8').decode(buf), cssBase);
  return withLastCookie(new Response(out, { status: resp.status, statusText: resp.statusText, headers }), target);
}

/* ------------------------------------------------------------------ */
/* Cookie 域转换                                                        */
/* ------------------------------------------------------------------ */

function hostKey(host) {
  return host.replace(/[^a-zA-Z0-9]/g, '-');
}

/** upstream 的 Set-Cookie → 转存到 Worker 域（名字加 host 前缀隔离） */
function convertSetCookie(sc, targetHost) {
  const semi = sc.indexOf(';');
  const nv = semi < 0 ? sc : sc.slice(0, semi);
  const attrs = semi < 0 ? [] : sc.slice(semi + 1).split(';');
  const eq = nv.indexOf('=');
  if (eq < 0) return null;
  const name = nv.slice(0, eq).trim();
  const value = nv.slice(eq + 1).trim();
  if (!name) return null;

  const out = ['wp_' + hostKey(targetHost) + '__' + name + '=' + value];
  let hasExpires = false;
  for (const a of attrs) {
    const t = a.trim();
    if (!t) continue;
    const k = t.split('=')[0].trim().toLowerCase();
    if (k === 'domain') continue;                    // Worker 域自己的 cookie，去掉 Domain
    if (k === 'path') { out.push('Path=/'); continue; }
    if (k === 'secure') { out.push('Secure'); continue; }
    if (k === 'httponly') { out.push('HttpOnly'); continue; }
    if (k === 'samesite') { out.push('SameSite=Lax'); continue; }
    if (k === 'expires') { hasExpires = true; out.push(t); continue; }
    if (k === 'max-age') { out.push(t); continue; }
  }
  if (!hasExpires && !attrs.some((a) => a.trim().toLowerCase().startsWith('max-age'))) {
    out.push('Max-Age=86400');
  }
  return out.join('; ');
}

/** 把 Worker 域上的代理 cookie 还原为目标站 Cookie 头 */
function restoreCookies(cookieHeader, targetHost) {
  if (!cookieHeader) return '';
  const prefix = 'wp_' + hostKey(targetHost) + '__';
  const out = [];
  for (const part of cookieHeader.split(';')) {
    const t = part.trim();
    if (!t) continue;
    if (t.startsWith(prefix)) out.push(t.slice(prefix.length));
  }
  return out.join('; ');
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

function withLastCookie(resp, target) {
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
    + '<p><a href="/">返回代理首页</a></p></div></body></html>',
    { status, headers: { 'Content-Type': 'text/html;charset=UTF-8' } },
  );
}

function homeHtml() {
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
    .feat { margin-top: 22px; text-align: left; background: #f6f9ff; border-radius: 10px; padding: 14px 18px; font-size: 12.5px; color: #445; line-height: 1.9; }
    .tip { margin-top: 14px; font-size: 12px; color: #99a; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Web Proxy Pro</h1>
    <p class="sub">基于 Cloudflare Workers 的复杂网页增强代理</p>
    <form onsubmit="go(event)">
      <input type="text" id="target" placeholder="输入网址，例如: wikipedia.org" required />
      <button type="submit">立即访问</button>
    </form>
    <div class="feat">
      <b>增强能力</b><br>
      - HTML/CSS 全量 URL 重写，样式图片不再错乱<br>
      - JS Hook：fetch / XHR / 动态跳转自动走代理<br>
      - Cookie 域转换与重定向跟随，登录态可保持<br>
      - WebSocket 转发 + 防盗链 Referer 伪装
    </div>
    <div class="tip">提示：请勿通过本代理登录涉及敏感信息的账号。</div>
  </div>
  <script>
    function go(e) {
      e.preventDefault();
      var val = document.getElementById('target').value.trim();
      if (!val.startsWith('http://') && !val.startsWith('https://')) val = 'https://' + val;
      window.location.href = window.location.origin + '/p/' + encodeURIComponent(val);
    }
  </script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* 客户端 Hook 脚本（注入到每个代理页面）                                  */
/* ------------------------------------------------------------------ */

const HOOK_JS = `
(function () {
  'use strict';
  var BASE = window.__WP_BASE__;
  if (!BASE) return;
  var ORIGIN = location.origin;
  var SKIP = /^(data:|blob:|javascript:|mailto:|about:|tel:|sms:|urn:|#)/i;
  var PREFIX = '/p/';

  function enc(abs) {
    var i = abs.indexOf('#');
    if (i >= 0) return PREFIX + encodeURIComponent(abs.slice(0, i)) + abs.slice(i);
    return PREFIX + encodeURIComponent(abs);
  }

  function toProxy(u, base) {
    try {
      if (u == null) return u;
      u = String(u);
      var t = u.trim();
      if (!t || SKIP.test(t)) return u;
      var abs = new URL(u, base || document.baseURI).href;
      if (abs.indexOf(ORIGIN + PREFIX) === 0) return abs;      // 已经是代理 URL
      if (new URL(abs).origin === ORIGIN) return enc(new URL(u, BASE).href); // 同域裸路径兜底
      return enc(abs);
    } catch (e) { return u; }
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

  /* ---- Location：assign / replace / href 赋值 ---- */
  try {
    var LP = Location.prototype;
    ['assign', 'replace'].forEach(function (m) {
      var om = LP[m];
      LP[m] = function (u) { return om.call(this, toProxy(u)); };
    });
    var dh = Object.getOwnPropertyDescriptor(LP, 'href');
    Object.defineProperty(LP, 'href', {
      get: dh.get,
      set: function (u) { return dh.set.call(this, toProxy(u)); },
      configurable: true, enumerable: true,
    });
  } catch (e) {}

  /* ---- window.open ---- */
  try {
    var owo = window.open;
    window.open = function (u) {
      var rest = Array.prototype.slice.call(arguments, 1);
      return owo.apply(this, [u == null ? u : toProxy(u)].concat(rest));
    };
  } catch (e) {}

  /* ---- setAttribute ---- */
  try {
    var osa = Element.prototype.setAttribute;
    var REWRITE_ATTRS = /^(src|href|action|poster|data|formaction)$/i;
    Element.prototype.setAttribute = function (n, v) {
      try {
        if (REWRITE_ATTRS.test(String(n)) && typeof v === 'string') v = toProxy(v);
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

  /* ---- WebSocket 转发 ---- */
  try {
    var OWS = window.WebSocket;
    function PWS(url, protocols) {
      var mapped = toProxy(url);
      var absUrl = new URL(mapped, location.href).href;
      return new OWS(absUrl.replace(/^http/, 'ws'), protocols);
    }
    PWS.prototype = OWS.prototype;
    PWS.CONNECTING = OWS.CONNECTING; PWS.OPEN = OWS.OPEN;
    PWS.CLOSING = OWS.CLOSING; PWS.CLOSED = OWS.CLOSED;
    window.WebSocket = PWS;
  } catch (e) {}

  /* ---- history.pushState / replaceState（SPA 路由） ---- */
  try {
    ['pushState', 'replaceState'].forEach(function (m) {
      var om = history[m].bind(history);
      history[m] = function (s, t, u) {
        try { if (u != null) u = toProxy(u); } catch (e) {}
        return om(s, t, u);
      };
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
      navigator.serviceWorker.register = function () {
        return Promise.reject(new Error('ServiceWorker disabled inside proxy'));
      };
    }
  } catch (e) {}
})();
`;
