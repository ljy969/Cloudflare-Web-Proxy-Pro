# 扩展（Extensions）

本目录收录基于 Cloudflare-Web-Proxy-Pro 同一账号生态的扩展项目，每个扩展一个子目录，互不影响、可单独部署。

| 扩展 | 说明 | 目录 |
|---|---|---|
| **CF Vault** | 文件托管 + JSON 文档数据库一体化服务：Cloudflare Pages/Workers + KV + D1；数值权限（0-7）+ 所属范围；在线管理台；CORS API；R2 自动适配 | [cfvault](./cfvault/README.md) |

## 扩展的约定

- 不修改本仓库主程序（`src/index.js`），均为独立 Worker/Pages 项目；
- 各自目录内含 `README.md`（介绍 + 对接方法）、`src/`（源码）、`schema.sql`（如有数据库）与 `wrangler.toml`（占位符）；
- 部署、配额、数据均在你的 Cloudflare 账号下，密钥只存 Cloudflare Secrets / 环境变量，不写入仓库。
