# Cloudflare Web Proxy Pro

<p align="center">
  <img src="https://img.shields.io/badge/platform-Cloudflare%20Workers-orange" alt="platform">
  <img src="https://img.shields.io/badge/runtime-serverless-blue" alt="serverless">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
  <img src="https://img.shields.io/badge/cost-free-brightgreen" alt="free">
</p>

一个基于 **Cloudflare Workers** 的免费、无服务器（Serverless）Web 代理。
本仓库是 [ljy969/Cloudflare-Web-Proxy](https://github.com/ljy969/Cloudflare-Web-Proxy) 的**复杂网页增强版**：
通过全量 URL 重写 + 客户端 JS Hook + Cookie 域转换，让样式复杂的动态网页也能正常打开。

[English](#english) | 简体中文

---

## 功能特性

**基础**
- **完全免费**：Cloudflare Workers 免费版每天 10 万次请求
- **全球加速**：运行在 Cloudflare 全球边缘节点，延迟低
- **免运维**：无需 VPS，无需维护 Linux
- **自带界面**：内置网址输入页面，打开即用
- **开源透明**：全部代码公开，可自由审查与修改

**复杂网页增强（本版新增）**
- **全量 URL 重写**：HTML 中 `a/img/link/script/iframe/source/video/audio/embed/object/track/form/base` 的所有资源属性、`srcset`、内联 `style`、`<style>` 块与 CSS 文件中的 `url()` / `@import` 统一重写为代理地址（基于 HTMLRewriter 流式处理，无缓冲延迟）
- **JS Hook 注入**：自动注入客户端脚本，劫持 `fetch` / `XMLHttpRequest` / `location` 赋值与 `assign`/`replace` / `window.open` / `setAttribute` / DOM 反射属性（`el.src=...`）/ `history.pushState` / `WebSocket` / `document.cookie`，SPA 动态请求全部自动走代理
- **Cookie 域转换**：目标站 Cookie 自动转存到 Worker 域名下（按目标 host 前缀隔离互不串用），请求时还原回注，登录态 / 偏好设置可保持
- **重定向跟随**：3xx 的 `Location` 与 `meta refresh`、`Refresh` 头全部重写，跳转永不逃逸出代理
- **防盗链伪装**：`Referer` 固定为目标站 origin、`Origin` 重写、`Sec-Fetch-*` 等跨站特征头清理
- **WebSocket 转发**：`ws://` / `wss://` 经代理建立双向隧道
- **双模式 URL**：入口同时支持 `/p/https://example.com` 与 `/p/https%3A%2F%2Fexample.com`（重写输出统一为编码式，杜绝嵌套参数歧义）；同时兼容原版 `/?url=` 与 `/https://...` 入口
- **裸路径兜底**：页面漏网的根相对资源（如硬编码的 `/favicon.ico`）依据最近访问的目标站自动转发
- **安全头清理**：删除 `CSP`（含 meta 形式）、`X-Frame-Options`、`integrity`、`crossorigin`，杜绝资源被浏览器侧拦截

## 快速开始

### 前置要求

- 一个 [Cloudflare](https://www.cloudflare.com/) 账号（免费）
- [Node.js](https://nodejs.org/) 18+（仅使用命令行部署时需要）

### 方式一：通过 Cloudflare 控制台部署（推荐新手）

1. 登录 Cloudflare 控制台，进入 **Workers & Pages** → **创建** → **创建 Worker**。
2. 点击 **编辑代码**，清空默认内容。
3. 将本仓库 `src/index.js` 的全部内容粘贴进去。
4. 点击 **保存并部署**。

### 方式二：通过 Wrangler 命令行部署（推荐开发者）

```bash
# 1. 克隆仓库
git clone https://github.com/你的用户名/cloudflare-web-proxy-pro.git
cd cloudflare-web-proxy-pro

# 2. 安装依赖
npm install

# 3. 登录 Cloudflare 账号（会打开浏览器授权）
npx wrangler login

# 4. 部署到 Cloudflare
npm run deploy
```

部署成功后，终端会输出你的 Worker 地址，例如：
```
https://cloudflare-web-proxy-pro.你的子域.workers.dev
```

### 本地开发调试

```bash
npm run dev
# 默认在 http://localhost:8787 运行
```

## 使用方法

**方法 1：通过首页搜索框**

打开你的 Worker 地址，在输入框中填写网址（如 `wikipedia.org`），点击 **立即访问**。

**方法 2：直接拼接地址（两种形式等价）**

```
https://你的worker地址/p/https://www.wikipedia.org
https://你的worker地址/p/https%3A%2F%2Fwww.wikipedia.org
```

**方法 3：兼容原版入口**

```
https://你的worker地址/?url=www.wikipedia.org
https://你的worker地址/https://www.wikipedia.org
```

## 本地测试（新增）

本项目自带一套可复现的自动化测试：

```bash
# 终端 1：启动本地复杂测试站（含 CSS/JS/图片/iframe/重定向/Cookie/WebSocket 场景）
python3 test/test_site.py          # http://127.0.0.1:8901

# 终端 2：启动本地 Worker
npm run dev                        # http://localhost:8787

# 终端 2：运行 45 项断言测试（HTML/CSS 重写、Cookie、重定向、兜底、WebSocket…）
python3 test/test_proxy.py
```

测试内容覆盖：HTML 属性重写、`integrity`/`crossorigin`/CSP 删除、`<base>` 重写、srcset、
CSS `url()`/`@import`、JS 透传、API 透传、二进制透传、302/绝对 302/`meta refresh` 重写、
Set-Cookie 域转换与还原回注、Referer 伪装、Sec-Fetch 清理、GET 表单 query 合并、
POST 透传、`wp_last` 裸路径兜底、WebSocket 101 握手等。

## 绑定自定义域名（推荐）

`*.workers.dev` 域名在部分地区可能无法直接访问，建议绑定自己的域名：

1. 将域名的 DNS 托管到 Cloudflare。
2. 进入 Worker 详情页 → **设置** → **域和路由** → **添加自定义域**。
3. 输入你的子域名（如 `proxy.yourdomain.com`）并保存。

也可以在 `wrangler.toml` 中配置 `routes`，然后执行 `npm run deploy`。

## 已知限制

- 本质仍是**无浏览器沙箱的边缘代理**：`import()` 动态导入、Web Worker 内发起的请求、站点内嵌的第三方统计脚本直连等场景无法完全覆盖。
- 对强反爬站点（如 LinkedIn、Netflix、部分 Wikipedia 数据中心 IP 限流）、强登录态校验站点（金融、邮箱类）仍可能失败。
- 不改变 Cloudflare 免费版的 CPU/请求数限制；超大文件（>4MB 的 HTML/CSS）自动降级为透传。

## 安全提示

- **请勿**通过本项目登录银行、支付、邮箱等涉及敏感信息的账号。
- 代理服务器可以看到经过它的明文请求内容，请只在可信环境中使用。
- 如需自用，建议绑定自定义域名并避免公开分享地址，以减少被滥用的风险。

## 免责声明

本项目仅供**学习、研究和个人合法使用**（如网络技术学习、开发调试、API 中转等）。
使用者应遵守所在地区的法律法规以及 Cloudflare 的服务条款。
因使用本项目产生的任何后果，由使用者自行承担，作者不承担任何责任。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。

---

<a name="english"></a>
## English Summary

**Cloudflare Web Proxy Pro** is a free, serverless web proxy built on Cloudflare Workers, enhanced for complex web pages.

- Full URL rewriting for HTML attributes, `srcset`, inline styles and CSS (`url()` / `@import`) via HTMLRewriter
- Client-side JS hooks for `fetch` / `XHR` / `location` / `setAttribute` / reflected DOM props / `WebSocket` / `history.pushState` / `document.cookie`
- Cross-domain cookie conversion (host-prefixed isolation on the worker domain)
- 3xx / `meta refresh` / `Refresh` redirect rewriting so navigation never escapes the proxy
- Referer spoofing and `Sec-Fetch-*` header stripping
- Dual-mode entry: `/p/https://example.com` and `/p/https%3A%2F%2Fexample.com`, plus legacy `/?url=`
- Bare-path fallback via `wp_last` cookie for leaked root-relative resources

```bash
npm install
npx wrangler login
npm run deploy
```

> Use responsibly and do not use this proxy for sensitive accounts.
