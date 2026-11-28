export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. 如果访问首页，返回一个带搜索框的精美 HTML 页面
    if (url.pathname === "/" && !url.searchParams.has("url")) {
      return new Response(getHtmlContent(), {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      });
    }

    // 2. 提取目标 URL
    let targetUrl = url.searchParams.get("url") || url.pathname.slice(1) + url.search;

    if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
      targetUrl = "https://" + targetUrl;
    }

    try {
      // 3. 构造代理请求头，伪装请求
      const newHeaders = new Headers(request.headers);
      newHeaders.set("Host", new URL(targetUrl).host);
      newHeaders.set("Referer", targetUrl);
      newHeaders.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");

      const modifiedRequest = new Request(targetUrl, {
        method: request.method,
        headers: newHeaders,
        body: request.body,
        redirect: "follow",
      });

      // 4. 发送请求给目标网站
      const response = await fetch(modifiedRequest);

      // 5. 修改响应头，允许跨域
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set("Access-Control-Allow-Origin", "*");
      responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
      // 移除可能阻止网页在 iframe 中打开的安全头
      responseHeaders.delete("X-Frame-Options");
      responseHeaders.delete("Content-Security-Policy");

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (err) {
      return new Response("代理访问出错: " + err.message, { status: 500 });
    }
  },
};

// 首页 UI 界面模板
function getHtmlContent() {
  return `
  <!DOCTYPE html>
  <html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>我的私密 Web Proxy</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; background-color: #f0f2f5; }
      .container { background: white; padding: 40px; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.08); text-align: center; max-width: 500px; width: 90%; }
      h1 { margin-bottom: 24px; color: #1a73e8; font-size: 24px; }
      input[type="text"] { width: 100%; padding: 12px 16px; border: 2px solid #e1e4e8; border-radius: 8px; font-size: 16px; box-sizing: border-box; outline: none; transition: border-color 0.2s; }
      input[type="text"]:focus { border-color: #1a73e8; }
      button { margin-top: 16px; width: 100%; padding: 12px; background-color: #1a73e8; color: white; border: none; border-radius: 8px; font-size: 16px; cursor: pointer; font-weight: bold; transition: background-color 0.2s; }
      button:hover { background-color: #1557b0; }
      .tip { margin-top: 15px; font-size: 12px; color: #666; }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>🌐 Web Proxy 代理访问</h1>
      <form onsubmit="go(event)">
        <input type="text" id="target" placeholder="输入网址，例如: wikipedia.org" required />
        <button type="submit">立即访问</button>
      </form>
      <div class="tip">提示：如果打开部分网站样式错乱，属于轻量代理的正常现象。</div>
    </div>
    <script>
      function go(e) {
        e.preventDefault();
        let val = document.getElementById('target').value.trim();
        if (!val.startsWith('http://') && !val.startsWith('https://')) {
          val = 'https://' + val;
        }
        window.location.href = window.location.origin + '/' + val;
      }
    </script>
  </body>
  </html>
  `;
}
