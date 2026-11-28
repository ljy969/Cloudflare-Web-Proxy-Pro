# Cloudflare Web Proxy

<p align="center">
  <img src="https://img.shields.io/badge/platform-Cloudflare%20Workers-orange" alt="platform">
  <img src="https://img.shields.io/badge/runtime-serverless-blue" alt="serverless">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
  <img src="https://img.shields.io/badge/cost-free-brightgreen" alt="free">
</p>

一个基于 **Cloudflare Workers** 的免费、无服务器（Serverless）Web 代理。
无需购买服务器，部署后即可通过自带的搜索界面访问网页。

[English](#english) | 简体中文

---

## ✨ 功能特性

- 🆓 **完全免费**：Cloudflare Workers 免费版每天 10 万次请求
- ⚡ **全球加速**：运行在 Cloudflare 全球边缘节点，延迟低
- 🛠 **免运维**：无需 VPS，无需维护 Linux
- 🖥 **自带界面**：内置简洁的网址输入页面，打开即用
- 🔓 **开源透明**：全部代码公开，可自由审查与修改

## 📸 预览

> 部署后的首页效果（可在此处放置截图，如 `docs/preview.png`）

## 🚀 快速开始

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
git clone https://github.com/你的用户名/cloudflare-web-proxy.git
cd cloudflare-web-proxy

# 2. 安装依赖
npm install

# 3. 登录 Cloudflare 账号（会打开浏览器授权）
npx wrangler login

# 4. 部署到 Cloudflare
npm run deploy
```

部署成功后，终端会输出你的 Worker 地址，例如：
```
https://cloudflare-web-proxy.你的子域.workers.dev
```

### 本地开发调试

```bash
npm run dev
```
默认在 `http://localhost:8787` 运行。

## 📖 使用方法

**方法 1：通过首页搜索框**

打开你的 Worker 地址，在输入框中填写网址（如 `wikipedia.org`），点击 **立即访问**。

**方法 2：直接拼接地址**

```
https://你的worker地址/https://www.wikipedia.org
```

## 🌐 绑定自定义域名（推荐）

`*.workers.dev` 域名在部分地区可能无法直接访问，建议绑定自己的域名：

1. 将域名的 DNS 托管到 Cloudflare。
2. 进入 Worker 详情页 → **设置** → **域和路由** → **添加自定义域**。
3. 输入你的子域名（如 `proxy.yourdomain.com`）并保存。

也可以在 `wrangler.toml` 中配置 `routes`，然后执行 `npm run deploy`。

## ⚠️ 已知限制

- 这是**轻量级反向代理**，对于大量依赖复杂 JavaScript、WebSocket 或流媒体的网站（如 YouTube、X/Twitter、Netflix），可能出现样式错乱或资源加载失败。
- 适合：维基百科、技术文档、博客文章、GitHub 等静态或半静态页面。
- 不支持部分需要登录态或严格校验的网站。

## 🔐 安全提示

- **请勿**通过本项目登录银行、支付、邮箱等涉及敏感信息的账号。
- 代理服务器可以看到经过它的明文请求内容，请只在可信环境中使用。
- 如需自用，建议绑定自定义域名并避免公开分享地址，以减少被滥用的风险。

## 📜 免责声明

本项目仅供**学习、研究和个人合法使用**（如网络技术学习、开发调试、API 中转等）。
使用者应遵守所在地区的法律法规以及 Cloudflare 的服务条款。
因使用本项目产生的任何后果，由使用者自行承担，作者不承担任何责任。

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

1. Fork 本仓库
2. 创建你的功能分支（`git checkout -b feature/AmazingFeature`）
3. 提交修改（`git commit -m 'Add some AmazingFeature'`）
4. 推送到分支（`git push origin feature/AmazingFeature`）
5. 发起 Pull Request

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源。

---

<a name="english"></a>
## English Summary

**Cloudflare Web Proxy** is a free, serverless web proxy built on Cloudflare Workers.
Deploy in minutes via the Cloudflare dashboard or Wrangler CLI, then browse through the built-in search page.

- Free tier friendly (100k requests/day)
- Runs on Cloudflare's global edge network
- No VPS or server maintenance required
- MIT licensed

```bash
git clone https://github.com/your-username/cloudflare-web-proxy.git
cd cloudflare-web-proxy
npm install
npx wrangler login
npm run deploy
```

> Use responsibly and do not use this proxy for sensitive accounts.
