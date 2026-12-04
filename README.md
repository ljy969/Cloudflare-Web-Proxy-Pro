# Cloudflare Web Proxy Pro

<p align="center">
  <img src="https://img.shields.io/badge/platform-Cloudflare%20Workers-orange" alt="platform">
  <img src="https://img.shields.io/badge/runtime-serverless-blue" alt="serverless">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
  <img src="https://img.shields.io/badge/cost-free-brightgreen" alt="free">
</p>

一个基于 **Cloudflare Workers** 的免费、无服务器（Serverless）Web 代理。

[English](#english) | 简体中文

> **v2.6 更新
>
> 1. **根路径原始 URL 主入口**（cf-proxy-ex 的签名用法）：`https://代理域名/https://目标站/任意路径`
>    直接代理，URL 可读、可直接拼接；页面内无前导斜杠的相对地址由浏览器天然解析到正确
>    目标。无协议形式 `/example.com/a` 自动 302 补 https；`/p/编码` 与 `/?url=` 保留为
>    兼容入口（GET 302 到根路径规范形式，POST 直通防方法丢失）；首页表单/快捷入口
>    同步改为根路径用法（cf-proxy-ex 体验）。
> 2. **源码级 location 替换 + `__wpLocation` 替身**（cf-proxy-ex 的 ProxyLocation 手法）：
>    `window.location` 全部成员是 [LegacyUnforgeable]，页面 JS 无法 hook，
>    「location.href = 绝对地址」必然逃逸。服务端把 HTML（≤2MB）与 JS（≤4MB）源码中的
>    `window.location` / `document.location` / `location.href` / `location.replace(` /
>    `location.assign(` / `location=` 替换为 `__wpLocation`（带标识符边界断言，不破坏
>    `obj.location` 与字符串字面量）：读 → 返回真实目标 URL，写 → 经代理导航永不逃逸。
>    大 HTML（>2MB）保持流式重写不受影响；重写后的 JS 副本仍进边缘缓存，热路径零开销。
> 3. **MutationObserver 动态重写**：innerHTML / insertAdjacentHTML 解析产生的属性不走
>    setAttribute hook，监听 documentElement 子树动态补一轮 URL 重写，并剥离动态加入的
>    `integrity` / `crossorigin`（SRI 校验必败）。
> 4. **script 加载失败重试**：error 捕获阶段对失败的 `<script src>` 去 integrity、
>    重写地址后重挂一次，抢救被 SRI/CSP 拦截的关键脚本。
> 5. 保留 v2.3-v2.5 全部能力（三层缓存 / gzip 自适应 / Cookie 父域链 / Consent 预置 /
>    WebSocket / 防滥用）。性能基准与 v2.5 持平（热路径全部在噪声范围内）。

> **v2.5 更新**
>
> 1. **可选访问密码**（`env.PASSWORD`，留空 = 关闭，默认关闭、行为与 v2.4 完全一致）：
>    cf-proxy-ex 的核心经验——无密码公开代理会被爬虫/扫描器轰炸，免费版每日 10 万
>    请求配额被耗尽后触发 Cloudflare 限速，这是「代理越用越慢」的现实根因之一。
>    密码 cookie 仅存 SHA-256 摘要（非明文，泄露 cookie 不泄露密码），输入一次 7 天免验证；
> 2. **无凭证分级拒绝**：导航请求返回密码页；子资源/XHR 直接 403 JSON——防止浏览器
>    对整页资源逐个触发密码请求的风暴；凭证有效一律放行（自用自动化脚本友好）；
> 3. **恶意爬虫拦截**：Bytespider 等无视 robots.txt 的爬虫 UA 无凭证直接 403
>    （cf-proxy-ex 选择污染结果，这里 403 更省 CPU 与带宽）；`robots.txt` 恒返回
>    `Disallow all`，防止代理站被搜索引擎收录后遭到扫描；
> 4. **URL 规范化修复**（cf-proxy-ex #63 同款问题）：`/p/HTTPS://EXAMPLE.COM` 等大写
>    host 形式与 Cloudflare URL Normalization 冲突会造成无限重定向/无法访问，
>    现统一 302 到规范形式（幂等不循环，仅 GET/HEAD，POST 直通避免方法丢失）；
> 5. 密码开启时经本地 wrangler + 真实无头浏览器端到端验证（摘要 cookie 写入、
>    错误密码提示、免验证重访），性能基准与 v2.4 持平（密码关闭时仅多 1 次 UA 正则）。

> **v2.4 更新（专项提速二阶段，参考 cmliu/edgetunnel 的边缘加速思路）**
>
> 1. 显式 Cache API 边缘缓存层（`caches.default`）：静态子资源先查 Worker 侧缓存，
>    命中直接返回重写完成的最终副本（零回源 RTT、零处理开销），不受源站
>    `Cache-Control: private` 限制（Google 图片正是 private）；本地 dev、绑定
>    自定义域名的生产环境均生效（workers.dev 上 Cache API 为 no-op，由
>    cf.cacheEverything 层兜底，两层互补）；
> 2. gzip 压缩直通：非重写类静态子资源回源时请求 gzip，若上游返回压缩体则
>    连头带体透传（不解压、不重压），跨洋回源带宽可省 60-80%；读响应首 2 字节
>    魔数自适应——生产/本地对 content-encoding 处理差异下均正确；
> 3. `X-Cache: HIT/MISS` 响应头可观测；缓存命中路径零转换开销；
> 4. 实测（模拟 150ms 源站 RTT 的受控实验）：热访问单资源 153.8ms → 2.4ms
>    （约 64 倍）；整页加载（页面+5 资源）205-295ms → 50-53ms（约 4-5 倍）。
>
> **部署侧提速（重要）**：`*.workers.dev` 在国内部分网络下 DNS 污染/绕路严重，
> 是「用代理慢」的第一大根因 —— 参考下方「部署侧提速指南」绑定自定义域名 + 优选 IP。

> **v2.3 更新（专项提速一阶段）**
>
> 1. 浏览器缓存：静态子资源统一下发 `Cache-Control: public, max-age=600, stale-while-revalidate=604800`，
>    翻页/回退不再逐个回源拉取 JS/CSS/图片（本地实测二次加载 8/10 资源命中缓存，耗时降为 1/3）；
> 2. 边缘缓存按「Sec-Fetch-Dest + 扩展名」双维度识别：Wikipedia `/w/load.php` 这类无扩展名大包、
>    Google `?sz=` 图片首次可缓存，TTL 分层（2xx 存 4h / 3xx 1h / 其他 60s）；
> 3. 静态子资源不再透传 Set-Cookie（防边缘缓存串号）；hook.js 改长缓存 + `?v=` 版本化注入；
> 4. `wrangler.toml` 启用 Smart Placement（免费）：自动把 Worker 调度到离源站更近的节点；
> 5. 详见下方「性能优化说明」（含 workers.dev 域名慢、建议绑定自定义域名等部署侧措施）。

> **v2.2 更新（修复「回到主页被劫持」）**
>
> 1. 根路径 `/` 恒定展示代理首页：此前访问过任意网站后，`wp_last` cookie 会把根路径
>    重定向到最近访问的站点，导致在地址栏输入代理域名永远打不开首页，只能手动删 Cookie；
> 2. 首页新增「继续上次访问」快捷入口（读取 `wp_last` 展示最近站点，一键返回）；
> 3. `wp_last` 职责收窄为「服务端非根裸路径兜底」（favicon 等漏网资源转发）；
> 4. hook 端裸路径改按当前页面目标站解析，多标签下不再被其他标签页的 `wp_last` 带偏。

> **v2.1 更新（针对 Google / YouTube / Wikipedia 打不开的专项修复）**
>
> 1. Cookie 父域链：`Domain=.google.com` 域级 Cookie 全子域共享，修复同意墙 / 登录态丢失
> 2. 转存 Cookie 改为 `SameSite=None; Secure`，iframe / 嵌入场景可收 Cookie
> 3. Google 系上游 Cookie 预置（`CONSENT` / `SOCS`），跳过同意页跳转循环
> 4. UA 透传 + Referer 保真（还原真实页面 URL）+ 写操作 Origin 伪装
> 5. 修复 location hook 实际无效的问题：全局点击捕获防逃逸 + `document.URL/documentURI/baseURI`
>    伪装 + history 跨 realm iframe 补丁（YouTube 首页地址栏被改写成裸路径的根因）
> 6. 新增 EventSource / sendBeacon hook；静态资源边缘缓存缓解 Wikipedia 限流
> 7. 修复相对代理路径二次编码、`wp_last` 被子资源刷新等问题；v2.2 起根路径恒定展示代理首页，
>    `/__wp/home` 保留为固定入口

---

## 功能特性

**基础**
- **完全免费**：Cloudflare Workers 免费版每天 10 万次请求
- **全球加速**：运行在 Cloudflare 全球边缘节点，延迟低
- **免运维**：无需 VPS，无需维护 Linux
- **自带界面**：内置网址输入页面，打开即用
- **开源透明**：全部代码公开，可自由审查与修改

**复杂网页增强（本版新增）**
- **根路径代理入口（v2.6，cf-proxy-ex 方式）**：`https://代理域名/https://目标站/任意路径` 直接代理，URL 可读可拼接；无前导斜杠的相对地址由浏览器天然解析到正确目标；兼容入口 `/p/编码式`、`/p/原始拼接式`、`/?url=` 全部保留（GET 302 到根路径规范形式，POST 直通）
- **全量 URL 重写**：HTML 中 `a/img/link/script/iframe/source/video/audio/embed/object/track/form/base` 的所有资源属性、`formaction`、`iframe srcdoc`、`srcset`、内联 `style`、`<style>` 块与 CSS 文件中的 `url()` / `@import` 统一重写为代理地址（基于 HTMLRewriter 流式处理，无缓冲延迟）
- **源码级 location 替换（v2.6）**：HTML/JS 源码中的 location 引用替换为 `__wpLocation` 替身——读返回真实目标 URL、写经代理导航，`location.href = 绝对地址` 不再逃逸
- **JS Hook 注入**：自动注入客户端脚本，劫持 `fetch` / `XMLHttpRequest` / `window.open` / `setAttribute` / DOM 反射属性（`el.src=...`）/ `history.pushState`（含 History.prototype 与跨 realm iframe 补丁）/ `WebSocket` / `EventSource` / `navigator.sendBeacon` / `document.cookie`，SPA 动态请求全部自动走代理；全局点击捕获拦截未重写的绝对链接防逃逸
- **MutationObserver 动态重写（v2.6）**：动态插入节点（innerHTML 等）与属性修改自动补一轮 URL 重写，动态剥离 `integrity` / `crossorigin`；script 加载失败自动去 integrity 重试一次
- **Cookie 父域转换**：目标站 Cookie 自动转存到 Worker 域名下（host 精确 key + 父域 key 双层隔离），域级 Cookie（`Domain=.google.com`）跨子域共享，请求时还原回注；统一 `SameSite=None; Secure` 保证 iframe 场景可用
- **Consent 预置**：访问 Google / YouTube 无 Cookie 时自动预置 `CONSENT` / `SOCS`，跳过 EU 同意页跳转循环
- **请求头保真**：UA 透传客户端真实值、Referer 还原为真实目标页 URL、写操作 Origin 伪装为目标站、`Sec-Fetch-*` 等跨站特征头清理
- **重定向跟随**：3xx 的 `Location` 与 `meta refresh`、`Refresh` 头全部重写，跳转永不逃逸出代理
- **边缘缓存（v2.3/v2.4 增强）**：静态子资源按「Sec-Fetch-Dest + 扩展名」双维度识别（无扩展名大包也能命中），TTL 分层 2xx 存 4 小时；v2.4 增加显式 Cache API 层，命中返回重写完成的最终副本（零回源 RTT、零处理开销），`X-Cache: HIT/MISS` 可观测
- **浏览器缓存（v2.3 新增）**：静态子资源下发 `max-age=600, stale-while-revalidate=604800`，翻页/回退直接用本地缓存，过期后先返旧资源后台更新；页面与 API 不缓存，不影响登录态
- **压缩自适应（v2.4 新增）**：非重写类静态子资源回源请求 gzip，压缩体连头带体直通（回源带宽省 60-80%）；HTML/CSS 按需解压重写；魔数探测自适应生产/本地差异
- **WebSocket 转发**：`ws://` / `wss://` 经代理建立双向隧道
- **裸路径兜底**：页面漏网的根相对资源依据最近访问的目标站自动转发；`wp_last` 仅由页面导航刷新，不会被子资源污染；根路径 `/` 恒定展示代理首页（v2.2 修复，不再被 `wp_last` 劫持），`/__wp/home` 保留为固定入口，首页提供「继续上次访问」快捷链接
- **URL 视图伪装**：`document.URL` / `documentURI` / `baseURI` 伪装为目标 URL；location 读写经 `__wpLocation` 替身代理（v2.6）
- **安全头清理**：删除 `CSP`（含 meta 形式）、`X-Frame-Options`、`integrity`、`crossorigin`、`alt-svc`，杜绝资源被浏览器侧拦截

**防滥用体系（v2.5 新增，参考 cf-proxy-ex）**
- **可选访问密码**：`wrangler.toml` 的 `[vars] PASSWORD` 或 Dashboard Secret 配置，留空关闭；密码页中文 UI，浏览器端 SHA-256 摘要后写 cookie（明文密码不落 cookie），7 天免验证
- **分级拒绝**：无凭证导航 → 密码页；无凭证子资源/XHR → 403 JSON（防风暴）；凭证有效一律放行
- **爬虫拦截**：Bytespider/PetalBot/semrush 等已知恶意爬虫 UA 无凭证直接 403（密码关闭时也生效）
- **robots.txt**：恒返回 `User-Agent: * / Disallow: /`，防搜索引擎收录后被扫描滥用
- **URL 规范化**：大写 host/缺末尾斜杠/默认端口统一 302 到规范编码形式，规避 Cloudflare URL Normalization 无限重定向

## 性能优化与防滥用说明（v2.3-v2.5）

代理速度 = 客户端→Worker RTT + Worker→目标站 RTT + 传输量。代码侧（v2.3/v2.4 已做）：

| 层 | 措施 | 效果 |
| --- | --- | --- |
| 浏览器 | 静态资源 `max-age=600 + SWR 7 天` | 翻页/回退不再重新拉取 JS/CSS/图片（重复访问提速最大头） |
| 浏览器 | hook.js 长缓存 + `?v=` 版本化 | 每页省一次再验证往返 |
| Worker（Cache API） | 显式缓存重写完成的静态子资源（v2.4） | 命中零回源 RTT、零处理开销；实测模拟 150ms 源站延迟的热访问 153.8ms → 2.4ms（约 64 倍），整页 205-295ms → 50-53ms（约 4-5 倍） |
| Cloudflare 边缘 | `cacheEverything + cacheTtlByStatus`（按 Sec-Fetch-Dest 识别） | 同节点所有用户共享静态资源，目标站限流时也能秒开（workers.dev 上生效的层） |
| 回源传输 | gzip 压缩直通（v2.4） | 跨洋回源带宽省 60-80%，并省 Worker 侧解压 CPU |
| Worker 调度 | Smart Placement（免费，wrangler.toml 已启用） | 回源占比高时自动靠近源站部署 |
| 配额保护（v2.5） | 访问密码 + 爬虫拦截 + robots.txt | 防爬虫/扫描器轰炸耗尽免费配额触发限速——「越用越慢」的现实根因之一 |

### 部署侧提速指南（重要，参考 edgetunnel 社区做法）

代码优化解决的是「Worker↔目标站」一段；「你↔Worker」一段由部署决定：

1. **绑定自定义域名（首选，收益最大）**
   - `*.workers.dev` 在国内部分网络环境下 DNS 污染/绕路严重，TLS 握手慢甚至打不开 —— 这是
     「用代理上网慢」的第一大根因；
   - 操作：把一个自有域名接入 Cloudflare（免费套餐即可），在 Worker 的「设置 → 触发器 →
     自定义域」添加子域名（如 `proxy.example.com`）；或取消 `wrangler.toml` 中 `routes` 的注释后重新部署；
   - 绑定自定义域名后 v2.4 的显式 Cache API 层在生产环境才真正生效（workers.dev 上是 no-op）。
2. **优选 IP（edgetunnel 社区的常用手段）**
   - 原理：Cloudflare Anycast 覆盖数千个边缘 IP，不同运营商到不同 IP 的延迟差异巨大；
   - 操作：用 [CloudflareSpeedTest](https://github.com/XIU2/CloudflareSpeedTest) 测出本地最快的
     CF IP，在本地 hosts 文件把 `proxy.example.com` 指到该 IP（域名仍需已接入 CF）；
   - 或将自定义域名 CNAME 到社区维护的优选域名（如 `bestcf.top` 一类，时效性自担），由 DNS
     返回经筛选的快速 CF IP。
3. **目标站本身慢/限流**：换 Worker 出口 IP（重新部署）或稍后重试；Wikipedia 等站点对数据中心
   IP 限流时，边缘缓存层可显著降低重复请求。
4. **视频等大流量媒体**：Workers 免费版有 CPU 时间限额，高清视频可能卡顿，属平台限制。
5. **调整缓存 TTL**：改 `src/index.js` 中 `BROWSER_CACHE_CC`、`EDGE_TTL` 与 `subCachePlan` 内的
   `cacheTtlByStatus` 即可；静态资源缓存 10 分钟意味着站点发新版 JS 后最多 10 分钟内可能旧新混用。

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

### 开启访问密码（v2.5，强烈建议）

无密码的公开代理会被爬虫/扫描器轰炸：免费版每日 10 万请求配额被耗尽后触发
Cloudflare 限速，代理会「越用越慢」（参考 cf-proxy-ex 的限速说明）。开启方法二选一：

```toml
# 方法一：wrangler.toml [vars]（随代码部署）
[vars]
PASSWORD = "你的密码"
```

```text
方法二（更安全，改密码无需重新部署）：Dashboard → Workers → 你的 Worker →
设置 → 变量和机密 → 添加 PASSWORD（类型选「机密」）。注意 Dashboard 上的值会
覆盖 wrangler.toml。
```

开启后首次访问会看到密码页，输入正确密码后 7 天内免重复验证；密码 cookie 仅存
SHA-256 摘要。本地开发时临时验证：`npx wrangler dev --var PASSWORD:demo123`。

### 本地开发调试

```bash
npm run dev
# 默认在 http://localhost:8787 运行
```

## 使用方法

**方法 1：通过首页搜索框 / 快捷入口**

打开你的 Worker 地址，在输入框中填写网址（如 `wikipedia.org`），点击 **立即访问**；或直接点击首页的 Wikipedia / GitHub / Google / DuckDuckGo 快捷入口。

**方法 2：在任意网址前面加上代理域名（v2.6 主入口，cf-proxy-ex 用法）**

```
https://你的worker地址/https://www.wikipedia.org
https://你的worker地址/https://github.com/ljy969/Cloudflare-Web-Proxy-Pro
https://你的worker地址/wikipedia.org        （无协议形式自动补 https）
```

**方法 3：兼容入口（v2.0-v2.5 旧链接继续可用）**

```
https://你的worker地址/p/https://www.wikipedia.org       （自动 302 到根路径规范形式）
https://你的worker地址/p/https%3A%2F%2Fwww.wikipedia.org （同上）
https://你的worker地址/?url=www.wikipedia.org            （同上）
```

## 本地测试（新增）

本项目自带一套可复现的自动化测试：

```bash
# 终端 1：启动本地复杂测试站（含 CSS/JS/图片/iframe/重定向/Cookie/WebSocket 场景）
python3 test/test_site.py          # http://127.0.0.1:8901

# 终端 2：启动本地 Worker
npm run dev                        # http://localhost:8787

# 终端 2：运行 107 项断言测试（HTML/CSS/JS 重写、location 替换、Cookie、重定向、兜底、缓存头、边缘缓存 HIT、gzip 压缩自适应、WebSocket、根路径入口、robots/爬虫拦截/URL 规范化…）
python3 test/test_proxy.py

# Cookie 父域链 / consent 预置 / Referer 保真 / location 替换 / 根路径路由等纯逻辑单元测试（无需 Worker 环境）
node test/unit.test.mjs            # 113 项（含 v2.2-v2.6 回归用例）

# v2.5 访问密码集成测试（自带启动 wrangler dev --var PASSWORD:demo123，无需手动前置）
python3 test/test_auth.py          # 10 项：密码页 / 403 分级拒绝 / 摘要放行 / robots
```

测试内容覆盖：HTML 属性重写（含 `formaction` / `iframe srcdoc`）、`integrity`/`crossorigin`/CSP 删除、
`<base>` 重写、srcset、CSS `url()`/`@import`、HTML/JS 源码级 location 替换（含字符串字面量/对象属性误伤防护）、
API 透传、二进制透传、302/绝对 302/`meta refresh` 重写、
Set-Cookie 域转换（父域归属 + `SameSite=None; Secure`）与还原回注（父域链 + 同名去重）、UA 透传、
Referer 保真、POST Origin 伪装、Sec-Fetch 清理、GET 表单 query 合并、POST 透传、
`wp_last` 非根裸路径兜底、根路径恒定首页（v2.2 回归）、首页「继续上次访问」入口、`/__wp/home` 固定入口、WebSocket 101 握手、
根路径主入口/兼容入口 302/无协议形式/单斜杠塌缩展开、JS 重写副本进边缘缓存等。

## 站点兼容性说明（v2.1 实测）

| 站点 | 状态 | 说明 |
| --- | --- | --- |
| Wikipedia | ✅ 基本可用 | 文章/图片/跨语言链接均为跨域资源，已全部代理重写；数据中心 IP 可能被 Wikimedia 限流（HTTP 403/429），换 Worker 出口 IP 或自绑域名可缓解，边缘缓存也能降低重复请求 |
| Google 首页 | ✅ 可用 | 完整渲染（Logo/搜索框/按钮/页脚），搜索框 GET 表单经代理提交 |
| Google 搜索 | ⚠️ 受限 | 搜索结果页对数据中心 IP 出现验证码（`/sorry`），这是 Google 对 Cloudflare Worker 出口 IP 的风控，代码层无法绕过；登录账号后风控会放宽 |
| YouTube 首页 | ✅ 基本可用 | 框架/导航/搜索/图标完整渲染；未登录匿名用户信息流为空属 YouTube 正常行为 |
| YouTube 视频页 | ⚠️ 受限 | 部分出口 IP 会被引导到 Google 验证码；播放依赖 googlevideo 流媒体令牌，与出口 IP 绑定，成功率因区域而异 |
| GitHub | ✅ 完全可用 | React SPA 渲染、仓库页、Issue 页均正常 |

通用限制（无法从代码层绕过）：Google 系对数据中心 IP 的验证码、站点自身的登录风控——`window.location.href = '绝对地址'` 型跳转已由 v2.6 的源码级 location 替换解决，极少数跨 realm 取原生 location 的写法（如 `win.location`）仍可能逃逸，代理会尽力兜底（点击捕获、裸路径回退）但无法保证 100% 拦截。

## 绑定自定义域名（推荐）

`*.workers.dev` 域名在部分地区可能无法直接访问，建议绑定自己的域名：

1. 将域名的 DNS 托管到 Cloudflare。
2. 进入 Worker 详情页 → **设置** → **域和路由** → **添加自定义域**。
3. 输入你的子域名（如 `proxy.yourdomain.com`）并保存。

也可以在 `wrangler.toml` 中配置 `routes`，然后执行 `npm run deploy`。

## 已知限制

- 本质仍是**无浏览器沙箱的边缘代理**：`import()` 动态导入、Web Worker 内发起的请求、站点内嵌的第三方统计脚本直连等场景无法完全覆盖。
- **location 替换覆盖范围**：源码级替换覆盖 HTML（≤2MB）内联脚本与 JS 文件（≤4MB）中的常见引用（`window.location` / `document.location` / `location.href` / `location.replace(` / `location.assign(` / `location=`）；超过体积上限的页面/脚本保持流式透传（运行时 hook 仍能拦截其发起的请求）；跨 realm 取原生 location 的写法（`win.location`、`top.location`）不在替换范围内。
- 对强反爬站点（Google 搜索验证码、部分数据中心 IP 限流）、强登录态校验站点（金融、邮箱类）仍可能失败。
- 不改变 Cloudflare 免费版的 CPU/请求数限制；超大文件（>2MB 的 HTML、>4MB 的 CSS/JS）自动降级为流式透传。

## 安全提示

- **请勿**通过本项目登录银行、支付、邮箱等涉及敏感信息的账号。
- 代理服务器可以看到经过它的明文请求内容，请只在可信环境中使用。
- 如需自用，建议绑定自定义域名并避免公开分享地址，以减少被滥用的风险。
- **公开部署务必开启访问密码**（见上文「开启访问密码」）：既防爬虫轰炸限速，也避免
  陌生人利用你的 Worker 访问违规内容导致账号被 Cloudflare 风控。
- 访问密码的 cookie 存的是 SHA-256 摘要而非明文密码，但传输层仍依赖 HTTPS
  （workers.dev 与自定义域名默认启用），请勿在与密码相同的其他站点复用密码。

## 免责声明

本项目仅供**学习、研究和个人合法使用**（如网络技术学习、开发调试、API 中转等）。
使用者应遵守所在地区的法律法规以及 Cloudflare 的服务条款。
因使用本项目产生的任何后果，由使用者自行承担，作者不承担任何责任。

## 与同类项目的差异（v2.6）

| 能力 | 原版 ljy969 | cf-proxy-ex | 本项目 v2.6 |
| --- | --- | --- | --- |
| URL 入口 | `/?url=` | `/https://...` | **根路径 `/https://...` 主入口（同 cf-proxy-ex）** + `/p/`、`/?url=` 兼容入口 |
| HTML 重写 | HTMLRewriter | 客户端 DOMParser 全文重写（服务端零重写，首屏闪变、SPA 兼容弱） | HTMLRewriter 流式 + 源码级 location 替换（≤2MB 缓冲，大页面仍流式） |
| location 逃逸 | 无法拦截 | `__location__yproxy__` 替身 | `__wpLocation` 替身（带标识符边界断言，字符串/对象属性不误伤） |
| 动态 DOM | 无 | MutationObserver + script 重试 | 同款（MutationObserver 重写 + integrity 剥离 + script 失败重试） |
| 访问密码 | 无 | 有（明文 cookie） | 有（SHA-256 摘要 cookie + 分级拒绝） |
| 爬虫拦截 / robots | 无 | 有 | 有（403 快速拒绝） |
| 静态资源缓存 | 无 | 无 | 浏览器 SWR + 显式 Cache API + cf 边缘三层 |
| Cookie 跨站 | 全局共享 | host 级 | 父域链（Google/YouTube 登录态可保持） |
| URL 规范化 | 无 | 有（#63） | 有（幂等 302，GET/HEAD only，兼容入口统一归一） |
| 性能专项 | 无 | 客户端承担重写省 CPU | 缓存/压缩直通/Smart Placement，实测整页 50-65ms |

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。

---

<a name="english"></a>
## English Summary

**Cloudflare Web Proxy Pro** (v2.6) is a free, serverless web proxy built on Cloudflare Workers, enhanced for complex web pages, adopting the cf-proxy-ex proxying approach (root-path raw URLs `/https://target/...`, source-level `__wpLocation` location stub, MutationObserver dynamic rewriting, script-error retry) while keeping the streaming HTMLRewriter, three-layer caching and parent-domain cookies that go beyond it.

- Full URL rewriting for HTML attributes (incl. `formaction`, `iframe srcdoc`), `srcset`, inline styles and CSS (`url()` / `@import`) via HTMLRewriter
- Client-side JS hooks for `fetch` / `XHR` / `window.open` / `setAttribute` / reflected DOM props / `WebSocket` / `EventSource` / `sendBeacon` / `history.pushState` (instance + prototype + cross-realm iframe patching) / `document.cookie`, plus a global click-capture to stop navigation escapes
- Parent-domain cookie conversion (`Domain=.google.com` cookies shared across subdomains) with `SameSite=None; Secure`
- Google consent cookie seeding (`CONSENT` / `SOCS`) to skip the EU consent wall
- UA passthrough, real-page Referer restoration, Origin spoofing for mutating requests, `Sec-Fetch-*` stripping
- Edge caching for static subresources, detected by both `Sec-Fetch-Dest` and file extension (extension-less bundles like Wikipedia's `load.php` are cached too), with tiered TTLs
- Explicit Cache API layer (v2.4): fully-rewritten static responses are cached and served with zero origin RTT and zero processing on hit (`X-Cache: HIT/MISS`); adaptive gzip passthrough (v2.4) keeps compressed origin bodies intact for non-rewritten assets, cutting origin bandwidth by 60-80%
- Browser-side caching (`max-age=600, stale-while-revalidate=604800`) for static assets so repeat navigations skip the proxy entirely; pages and APIs stay uncached
- Long-cached, versioned hook script and Smart Placement enabled in `wrangler.toml`
- Root-path entry (v2.6, cf-proxy-ex style): `https://proxy.domain/https://target/any/path` served directly; legacy entries `/p/<encoded>`, `/p/<raw>` and `/?url=` all still work (GET 302 to the canonical root-path form, POST proxied without redirect)
- Bare-path fallback via the `wp_last` cookie (navigation-only updates, non-root paths only); the root `/` always serves the proxy home (v2.2 fix) with a "resume last visit" shortcut, and `/__wp/home` remains a fixed entry
- `document.URL` / `documentURI` / `baseURI` spoofed to the target URL
- Anti-abuse suite (v2.5, inspired by cf-proxy-ex): optional access password (`PASSWORD` env var, SHA-256 digest cookie, tiered rejection — password page for navigations, 403 JSON for subresources), known malicious-crawler UA blocking (403), `robots.txt` always `Disallow all`, and canonical-URL normalization redirects fixing infinite-redirect loops caused by Cloudflare URL Normalization (cf-proxy-ex #63)

```bash
npm install
npx wrangler login
npm run deploy
```

> Use responsibly and do not use this proxy for sensitive accounts. Google may still show captchas for datacenter IPs — that is beyond what code can fix.
