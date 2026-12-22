<div align="center">

# Cloudflare Web Proxy Pro

基于 **Cloudflare Workers** 的无服务器 Web 代理。在浏览器里输入网址即可访问页面，无需自建 VPS。

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f6821f?style=flat&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
![Serverless](https://img.shields.io/badge/Runtime-Serverless-52657B?style=flat)
[![README v2.7](https://img.shields.io/badge/README-v2.7-4169E1?style=flat)](#更新日志)
[![MIT License](https://img.shields.io/badge/MIT-License-168569?style=flat)](./LICENSE)

[项目演示](#项目演示)　·　[核心功能](#核心功能)　·　[快速开始](#快速开始)　·　[使用指南](#使用指南)　·　[安全与限制](#安全与限制)　·　[English](#english-summary)

</div>

## 项目演示

| 视频速览 | 首页截图 |
| :---: | :---: |
| [<img src="./docs/demo.gif" width="480" alt="动图：从首页输入网址，再查看不同站点的页面效果">][watch] | [<img src="./docs/preview.png" width="480" alt="Web Proxy 首页的输入框与立即访问按钮">](./docs/preview.png) |

<div align="center">

**[▶ 播放演示 · 00:47][watch]**　·　[仓库内的 MP4][video]　·　[下载原片][download]　·　[查看原图](./docs/preview.png)

</div>

视频从首页输入网址开始，依次展示多个站点的页面效果（00:10）、页面资源与缓存（00:18），以及命令行部署（00:31）。原片为 1280 × 720，约 2.02 MiB。

[watch]: https://cdn.jsdelivr.net/gh/ljy969/Cloudflare-Web-Proxy-Pro@0c3119d5c9ed397300b658a4fbea875f2c72b7d4/src/Cloudflare%20Web%20Proxy%20Pro%20%E6%98%AF%E4%B8%80%E4%B8%AA%E5%9F%BA%E4%BA%8E%20Cloudflare%20Workers%20%E7%9A%84%E5%85%8D%E8%B4%B9%E3%80%81%E6%97%A0%E6%9C%8D.mp4
[video]: ./src/Cloudflare%20Web%20Proxy%20Pro%20%E6%98%AF%E4%B8%80%E4%B8%AA%E5%9F%BA%E4%BA%8E%20Cloudflare%20Workers%20%E7%9A%84%E5%85%8D%E8%B4%B9%E3%80%81%E6%97%A0%E6%9C%8D.mp4
[download]: https://raw.githubusercontent.com/ljy969/Cloudflare-Web-Proxy-Pro/0c3119d5c9ed397300b658a4fbea875f2c72b7d4/src/Cloudflare%20Web%20Proxy%20Pro%20%E6%98%AF%E4%B8%80%E4%B8%AA%E5%9F%BA%E4%BA%8E%20Cloudflare%20Workers%20%E7%9A%84%E5%85%8D%E8%B4%B9%E3%80%81%E6%97%A0%E6%9C%8D.mp4

## 核心功能

| 功能 | 使用体验 |
| :--- | :--- |
| **边缘部署** | 运行在 Cloudflare Workers 上，无需配置服务器或维护操作系统。 |
| **内置首页** | 输入网址、选择快捷入口，或从首页继续上一次访问。 |
| **页面适配** | 用 HTMLRewriter 处理链接、图片、样式和表单地址，兼顾动态加载的内容。 |
| **实时连接** | 支持 WebSocket 与 EventSource，适用于依赖实时更新的网页。 |
| **分层缓存** | 浏览器、Worker 和 Cloudflare 边缘共同缓存静态资源，减少重复加载。 |
| **访问保护** | 可设置访问密码，限制未授权请求，减少个人配额被占用的风险。 |

## 快速开始

准备一个 [Cloudflare 账号](https://dash.cloudflare.com/)。以下两种部署方式任选其一。免费计划有[请求量和 CPU 时间限制](https://developers.cloudflare.com/workers/platform/limits/)。

> **先保护访问入口。** 默认配置的 `PASSWORD` 为空，不会要求访问密码。请在可信环境中部署，设置独立的访问密码后再分享地址。不要把密码写入仓库。

### 方式一 · 控制台部署

1. 在 Cloudflare 控制台打开 **Workers & Pages**，创建一个 Worker。
2. 编辑代码，将默认示例替换为本仓库 [src/index.js](https://github.com/ljy969/Cloudflare-Web-Proxy-Pro/blob/main/src/index.js) 的完整内容。
3. 保存并部署，在 **设置 → 变量和机密** 中添加名为 `PASSWORD` 的 **Secret**，保存并使配置生效。
4. 用新的浏览器窗口打开 Worker 地址，确认先显示密码页，再进入首页。

### 方式二 · Wrangler 命令行

使用仍受支持的 [Node.js LTS](https://nodejs.org/) 和 Git 获取项目：

```bash
git clone https://github.com/ljy969/Cloudflare-Web-Proxy-Pro.git
cd Cloudflare-Web-Proxy-Pro
npm install
npx wrangler login
```

使用 Secret 前，先从本地 [wrangler.toml](https://github.com/ljy969/Cloudflare-Web-Proxy-Pro/blob/main/wrangler.toml) 的 `[vars]` 中移除同名的空 `PASSWORD` 声明，避免重复绑定。随后部署，并按提示输入密码：

```bash
npm run deploy
npx wrangler secret put PASSWORD
```

终端会输出 Worker 地址。请验证密码已生效。详细配置见 [Cloudflare Secrets 文档](https://developers.cloudflare.com/workers/configuration/secrets/)。

<details>
<summary><strong>本地预览与检查</strong></summary>

安装依赖后，在项目目录执行 `npm run dev`，打开终端显示的本地地址，通常是 `http://localhost:8787`。依次检查首页是否能打开、示例页是否加载、返回首页后能否继续访问。

当前仓库没有随附历史文档中提到的 `test/` 目录，因此这里不把依赖它的脚本列为必需步骤。

</details>

## 使用指南

### 从首页访问

打开自己的 Worker 地址，输入 `example.com`，点击 **立即访问**。回到根路径 `/` 会显示首页；如果已有访问记录，可以选择 **继续上次访问**。

### 直接打开链接

在目标网址前加上自己的 Worker 地址。以下是使用保留示例域名的格式说明：

```text
https://proxy.example.org/https://example.com/
```

| 入口 | 说明 |
| :--- | :--- |
| `/` 或 `/__wp/home` | 打开代理首页。 |
| `/https://example.com/` | v2.6 推荐的完整网址格式。 |
| `/example.com/` | 省略协议时默认使用 HTTPS。 |
| `/p/…`、`/?url=…` | 兼容旧版书签；建议新链接使用完整网址。 |

<details>
<summary><strong>绑定自定义域名</strong></summary>

将域名的 DNS 托管至 Cloudflare，在 Worker 的 **设置 → 域和路由** 中添加自定义域名。等待证书生效后，通过 HTTPS 打开新地址，再次检查访问保护。参见 [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。

</details>

## 性能优化

首次打开页面的耗时取决于用户到 Worker、Worker 到源站的网络延迟，以及页面资源的体积。重复访问时，静态资源可以利用下列机制减少等待。

| 层级 | 策略 |
| :--- | :--- |
| 浏览器 | 静态资源默认缓存 10 分钟；过期后允许在后台更新。 |
| Worker | Cache API 复用已处理的静态资源。可通过 `X-Cache: HIT` 或 `MISS` 查看命中情况。 |
| Cloudflare 边缘 | 按资源类型和响应状态设置缓存时间。页面与 API 不沿用静态资源的缓存策略。 |
| 传输与调度 | 适用时直接传输 gzip 压缩内容；项目配置已启用 Smart Placement。 |

<details>
<summary><strong>怎么看视频里的「64×」？</strong></summary>

这是 v2.4 在模拟源站往返延迟 150 ms 时记录的**单个静态资源缓存命中**结果，不是整站加速倍数。

| 原项目测试场景 | 未命中 | 命中 |
| :--- | ---: | ---: |
| 单个静态资源 | 153.8 ms | 2.4 ms |
| 页面及 5 个资源 | 205–295 ms | 50–53 ms |

实际结果会随区域、网络、缓存状态与源站响应变化。

</details>

## 兼容性说明

以下是原项目 v2.1 的观察记录，并非当前可用性保证。站点更新、浏览器策略和服务商限制都可能改变结果。

| 站点或场景 | 当时的表现 |
| :--- | :--- |
| Wikipedia | 文章、图片和跨语言链接基本可用；可能遇到限流。 |
| GitHub | 仓库和 Issue 页面可以正常浏览。 |
| Google | 首页可显示，搜索结果可能要求额外验证。 |
| YouTube | 首页基本可用，视频播放受地区及服务策略影响。 |

对动态模块、Web Worker、第三方脚本和大型页面的处理并不完整。部分资源可能直接连接原站，或导致页面显示异常。遇到访问限制，请遵守目标网站的规则。

## 安全与限制

> **不要通过代理登录银行、支付、邮箱等敏感账号。** 代理服务能够读取经过它的请求和响应内容。访问密码只限制谁能使用该服务，不会让代理本身看不到数据。

- 只使用自己管理或明确受信任的实例。不要把它当作匿名工具、VPN 或浏览器沙箱。
- 全程使用 HTTPS，不要公开分享实例地址或复用其他账号的密码。更换密码后请重新验证访问保护。
- Workers 免费计划当前每天有 100,000 次请求额度。一个页面可能产生多次请求，高清视频和复杂站点也可能触及平台限制。
- 仅用于学习、开发调试和经授权的合法用途。使用者须遵守当地法律、[Cloudflare 服务条款](https://www.cloudflare.com/terms/)及目标站点规则，并自行承担使用责任。

## 更新日志

**v2.7** · 安全与稳定性加固：新增目标地址守卫、上游超时、恒定时间密码比较、请求头清理、`X-Robots-Tag`，并新增 `npm test` 单元测试。

- **目标守卫**：拒绝回环、内网、链路本地与元数据地址，拒绝单段主机名与代理自身（主机 + 端口）；可用 `BLOCKED_HOSTS` 追加封禁域名。
- **上游超时**：等待响应头最多 25 秒，超时返回明确的 502 提示；响应头到达后不再计时，大文件不受影响。
- **访问密码**：摘要比对改为恒定时间算法。
- **本地联调**：`ALLOW_PRIVATE_TARGETS=true` 仅放宽内网检查，供 `wrangler dev` 使用，**线上请勿设置**。
- **已知限制**：Workers 无法在 DNS 解析后检查 IP；本版未加入速率限制。
- **测试**：`npm test`（守卫与密码比较，7 项）。


**v2.6** · 以根路径加完整网址作为主要入口，保留旧链接兼容性，改进页面跳转、动态内容和脚本加载的处理。

<details>
<summary><strong>查看 v2.1 – v2.5 的主要变化</strong></summary>

| 版本 | 变化 |
| :--- | :--- |
| v2.5 | 加入可选的访问密码、请求分级处理与 URL 规范化。 |
| v2.4 | 增加 Cache API、缓存命中标记和 gzip 直传。 |
| v2.3 | 优化浏览器缓存、静态资源识别及 Worker 调度。 |
| v2.2 | 修复根路径无法返回首页的问题，新增「继续上次访问」。 |
| v2.1 | 改进多域名页面、实时连接及常用站点的兼容性。 |

</details>

## 扩展（Extensions）

- [extensions/cfvault](./extensions/cfvault/README.md) — **CF Vault**：同一 Cloudflare 账号下的「文件托管 + JSON 文档数据库」一体化服务（Pages/Workers + KV + D1）。数值权限（0-7）+ 所属范围、在线管理台、CORS API、R2 自动适配。


## 开源协议

本项目采用 [MIT License](./LICENSE) 开源。Copyright © 2026 MOX。

[GitHub 仓库](https://github.com/ljy969/Cloudflare-Web-Proxy-Pro) · [反馈问题](https://github.com/ljy969/Cloudflare-Web-Proxy-Pro/issues) · [返回顶部](#cloudflare-web-proxy-pro)

---

## English Summary

**Cloudflare Web Proxy Pro** is a serverless web proxy built on Cloudflare Workers. Its browser-based home page accepts a URL and opens the requested site. The project includes HTML and CSS link handling, WebSocket support, layered static asset caching and optional password protection.

[Watch the 47-second demo][watch] · [Local MP4][video] · [Screenshot](./docs/preview.png) · [Quick start](#快速开始) · [MIT license](./LICENSE)

Deploy from the Workers dashboard or use Wrangler. Set `PASSWORD` as a Worker secret before sharing your instance. Use only trusted infrastructure for authorized browsing. The proxy can read traffic; never use it for sensitive accounts. Some dynamic sites and media streams may not work.
