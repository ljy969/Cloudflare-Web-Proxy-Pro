# CF Vault（cfvault）

> **轻量「文件托管 + JSON 数据库」一体化服务**，跑在 Cloudflare Pages / Workers 上，零服务器、零运维。

| 项目信息 | 内容 |
|---|---|
| 项目名称 | **cfvault**（CF Vault） |
| 文档标题 | 《CF Vault 项目介绍与对接指南》 |
| 编写者 | Operit 助手（受项目所有者委托整理） |
| 版本 / 日期 | v1.7 · 2026-12-22 |
| 在线地址 | https://cfvault.pages.dev |
| 管理台 | https://cfvault.pages.dev/ |
| 对接文档页 | https://cfvault.pages.dev/docs |

---

## 目录

- [一、项目是什么](#一项目是什么)
- [二、功能特性](#二功能特性)
- [三、权限模型：一个数字 + 一个范围](#三权限模型一个数字--一个范围)
- [四、对接方法（重点）](#四对接方法重点)
- [五、接口速查表](#五接口速查表)
- [六、数据分区与空间规划](#六数据分区与空间规划)
- [七、自部署（可选）](#七自部署可选)
- [八、错误码与注意事项](#八错误码与注意事项)
- [九、更新日志](#九更新日志)

---

## 一、项目是什么

**cfvault** 是一个部署在 Cloudflare 上的个人/小团队云存储服务：

1. **文件托管**：上传文件得到永久外链 `/f/<id>`，支持预览、下载、Range 断点续传、>25MB 自动分块上传（单文件最大 100MB）。
2. **在线管理台**：不写一行代码就能完成绝大多数操作——拖拽上传、搜索、批量删除、改名、复制、在线编辑文本文件、查看文件信息；内置「数据库」标签页可管理集合（新建/改名/复制/删除）与文档（新建/在线编辑 JSON/批量删除/条件查询）。
3. **JSON 文档数据库**：基于 Cloudflare D1（SQLite），按「集合 collection + 文档 id」存放任意 JSON（单文档 ≤ 256KB），提供 REST 风格 API 与等值条件查询。
4. **细分权限**：每个 API 密钥 = **数值权限（0-7）+ 所属范围**（类似 Android/Unix 权限位），最小权限、可随时吊销。
5. **为将来留好路**：KV 存储层默认可用；一旦账号开通 R2，新文件自动写入 R2、旧文件可一键迁移，并可纳入统一集中管理台。

**核心原则：能用管理台 GUI 做的，就不用写 API。** API 只是给脚本 / 外站 / 第三方程序对接用的。

---

## 二、功能特性

| 能力 | 说明 |
|---|---|
| 文件上传 | ≤25MB 直传；>25MB 自动分块（20MB/块，最多 100MB），断点续传友好 |
| 公开外链 | `GET /f/<id>`，不需密钥，支持 `Range`（206）、`?dl=1` 强制下载、CORS |
| 文件管理 | 列表 / 搜索 / 信息面板 / 改名 / 改 MIME / 复制 / 在线编辑文本 / 单个或批量删除 |
| 类型信息 | 每行显示类型徽章（文本/图片/视频/音频/文档/压缩包/程序/文件）+ 大小 · 分块数 · content-type · 时间 |
| 数据库 | D1 文档型 JSON DB：集合与文档 CRUD、集合改名/复制、批量删文档、等值查询 |
| 权限 | 数值 `perm` 0-7（4 读 · 2 写 · 1 管理）+ 所属范围 `scope`（`*` / `files` / `db` / `db/<集合>`） |
| 跨域 | 全部接口 CORS `*`，`OPTIONS` 预检返回 204，外站网页可直接 `fetch` |
| 存储适配 | KV 默认；绑定 R2（`FILES`）后自动读写 R2，`POST /api/migrate` 分批迁移旧文件 |
| 数据规划 | KV 分区前缀 `f:` 文件 / `p:` 分块 / `k:` 密钥 / `sys:` 统计；D1 独立 5GB；过期日志与孤儿分块自动清理 |
| 管理台 | 双标签页（📁 文件 / 🗄 数据库）、密钥管理、统计卡片、空间/请求/CPU 用量 |
| 管理台 v2 UI | 深色/浅色主题、文件搜索（按 `/` 聚焦）/排序（时间/名称/大小）/列表·网格切换、在线预览（图片/视频/音频/PDF/文本）、任意位置拖拽上传 + 进度条 + 取消、已选数量条、快捷键（`/` 搜索、`Esc` 关弹窗、`Ctrl+S` 保存）、响应式布局 |
| 性能 | 首屏只需 1 个聚合接口 `/api/home`；管理台 HTML 带 ETag（重载 304）；`/f/` 支持 ETag/304 + 60s 缓存；请求日志只读新 key；分块仅按需读取 |
| 文档页 | 在线 `/docs`：三步对接、权限数值表、接口一览、示例代码 |

---

## 三、权限模型：一个数字 + 一个范围

每个子密钥由 **两样东西** 决定能力：

```
密钥 = perm（数值权限 0-7） + scope（所属范围）
```

### 3.1 数值 `perm`（按位相加，类似 chmod）

| 位 | 名称 | 能做什么 |
|---|---|---|
| **4** | 读 | 看文件列表 / 文件信息；读数据库集合与文档、条件查询 |
| **2** | 写 | 上传 / 编辑 / 复制 / 改名 / 删除文件；建集合 / 写删文档 / 批量删 / 集合改名 / 复制集合（写自动包含读） |
| **1** | 管理 | 删除集合；**范围是 `*` 时**还能管理密钥 + 迁移维护 |

| 数值 | 含义 | 数值 | 含义 |
|---|---|---|---|
| 0 | 禁用 | 4 | 只读 |
| 1 | 仅管理 | 5 | 读 + 管理 |
| 2 | 只写（自动含读） | 6 | **读写（常用）** |
| 3 | 写 + 管理 | 7 | **读写 + 管理（完全）** |

### 3.2 所属范围 `scope`

| scope | 含义 |
|---|---|
| `*` | 全部（文件 + 数据库），默认 |
| `files` | 只管文件 |
| `db` | 数据库的全部集合 |
| `db/<集合名>` | 只属于某一个集合（如 `db/notes`） |

### 3.3 组合示例

| 需求 | perm | scope |
|---|---|---|
| 给朋友只读浏览 | 4 | `*` |
| 上传脚本（只动文件） | 6 | `files` |
| 某个应用的笔记只读 | 4 | `db/notes` |
| 某个应用独占一个集合（读+写+可删集合） | 7 | `db/notes` |
| 全权（可管密钥/维护） | 7 | `*` |
| 只让删集合（清理脚本） | 1 | `db` |

### 3.4 创建密钥

在管理台右上「密钥管理」里选 **范围** → 选 **数值** → 创建即可；也可以用 API：

```http
POST /api/keys
X-API-Key: <master 密钥>
Content-Type: application/json

{ "label": "上传脚本", "perm": 6, "scope": "files" }
```

返回（密钥只显示一次）：

```json
{ "ok": true, "key": "cv_xxxxxxxx...", "perm": 6, "scope": "files", "perms": ["files:read","files:write"] }
```

查当前密钥的权限：

```http
GET /api/verify
X-API-Key: <任意密钥>
→ { "ok": true, "label": "上传脚本", "perm": 6, "scope": "files", "perms": [...] }
```

**兼容旧写法**（仍然可用）：

```json
{ "label": "x", "role": "read" }                                  // = perm 4, scope *
{ "label": "y", "role": "write" }                                 // = perm 6, scope *
{ "label": "z", "perms": ["files:write", "db:notes:read"] }       // 旧的权限串数组
```

---

## 四、对接方法（重点）

### 4.1 基本约定

| 项目 | 约定 |
|---|---|
| Base URL | `https://cfvault.pages.dev` |
| 认证 | 请求头 `X-API-Key: <key>`，或 `Authorization: Bearer <key>` |
| 请求体 | 除上传外均为 JSON；上传是二进制 body |
| 返回 | JSON：成功 `{"ok":true,...}`；失败 `{"ok":false,"error":"原因"}`，HTTP 状态码对应错误 |
| 跨域 | 全部接口 CORS `*`（`Access-Control-Allow-Origin: *`），外站网页可直接 `fetch` |
| 公开地址 | `GET https://cfvault.pages.dev/f/<文件id>`（下载/预览，无需密钥） |

### 4.2 上传小文件（≤25MB）

**JavaScript（浏览器 / 外站）**

```js
const BASE = 'https://cfvault.pages.dev';
const KEY = 'YOUR_KEY';

const r = await fetch(BASE + '/api/upload?name=' + encodeURIComponent(file.name), {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': file.type || 'application/octet-stream' },
  body: file,
});
const j = await r.json();
// { ok: true, id: "a1b2c3d4e5f6a7b8.png", url: "/f/a1b2c3d4e5f6a7b8.png", name, size, type }
console.log('外链：' + BASE + j.url);
```

**curl**

```bash
curl -X POST "https://cfvault.pages.dev/api/upload?name=cat.jpg" \
  -H "X-API-Key: $KEY" -H "Content-Type: image/jpeg" \
  --data-binary @cat.jpg
```

### 4.3 分块上传（>25MB）

```js
// 1) init
const init = await (await fetch(BASE + '/api/upload/init', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: file.name, size: file.size, type: file.type }),
})).json();
// { ok:true, id, chunk: 20971520, parts: N }

// 2) 逐块上传（每块 ≤ 20MB）
for (let i = 0; i < init.parts; i++) {
  const blob = file.slice(i * init.chunk, Math.min(file.size, (i + 1) * init.chunk));
  await fetch(BASE + '/api/upload/chunk?id=' + init.id + '&i=' + i, {
    method: 'POST',
    headers: { 'X-API-Key': KEY, 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
}

// 3) finish
const fin = await (await fetch(BASE + '/api/upload/finish', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ id: init.id, name: file.name, size: file.size, type: file.type, parts: init.parts }),
})).json();
// { ok:true, id, url:"/f/<id>", name, size, type, parts }
```

### 4.4 文件管理

```js
// 列表（默认 100 条）
const list = await (await fetch(BASE + '/api/list?limit=100', { headers: { 'X-API-Key': KEY } })).json();

// 文件信息：名称 / 大小 / 类型 / 时间 / 分块数 / 存储(KV|R2) / 外链
const info = await (await fetch(BASE + '/api/info?id=' + id, { headers: { 'X-API-Key': KEY } })).json();
// { ok:true, n:"cat.jpg", s:12345, c:"image/jpeg", t:1730000000000, p:0, cs:0, storage:"kv", url:"/f/<id>" }

// 改名 / 改 MIME / 在线覆盖文本内容（content 为 UTF-8 字符串，≤25MB）
await fetch(BASE + '/api/update', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ id, name: 'new-name.jpg' }),
});

// 复制（分块文件也支持）
await fetch(BASE + '/api/copy', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ id, name: '副本.jpg' }),
});

// 删除（支持批量 ids，最多 100 个）
await fetch(BASE + '/api/delete', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ ids: [id1, id2] }),
});
```

### 4.5 数据库（D1 · JSON 文档）

文档路径规则：`/api/db/<集合>/<文档id>`，集合名和文档 id 允许 `A-Z a-z 0-9 _ - .`。

```js
// 写入 / 覆盖（集合不存在会自动创建）
await fetch(BASE + '/api/db/users/u_1001', {
  method: 'PUT',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: '小明', score: 98, tags: ['vip', 'beta'] }),
});

// 读单个文档 → { ok:true, collection:"users", id:"u_1001", data:{...}, created, updated }
const one = await (await fetch(BASE + '/api/db/users/u_1001', { headers: { 'X-API-Key': KEY } })).json();

// 文档列表（按更新时间倒序，默认 50，最大 200）
const docs = await (await fetch(BASE + '/api/db/users?limit=50&offset=0', { headers: { 'X-API-Key': KEY } })).json();

// 等值条件查询（最多 10 个字段）
const q = await (await fetch(BASE + '/api/db/users/query', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ where: { score: 98 }, limit: 20, offset: 0 }),
})).json();

// 批量删除文档
await fetch(BASE + '/api/db/users/batch-delete', {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ ids: ['u_1001', 'u_1002'] }),
});

// 集合管理（需要对应的写/管理权限）
await fetch(BASE + '/api/db', { method: 'POST', headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'notes', note: '我的笔记' }) });
await fetch(BASE + '/api/db/notes/rename', { method: 'POST', headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'notes2' }) });
await fetch(BASE + '/api/db/notes2/copy',   { method: 'POST', headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'notes3' }) });
await fetch(BASE + '/api/db/notes3', { method: 'DELETE', headers: { 'X-API-Key': KEY } });   // 删集合（需 perm 1 管理位）
```

### 4.6 Python 示例

```python
import requests

BASE = "https://cfvault.pages.dev"
H = {"X-API-Key": "YOUR_KEY"}

# 上传
r = requests.post(BASE + "/api/upload", params={"name": "hello.txt"},
                  headers={**H, "Content-Type": "text/plain"}, data="hello world")
print(r.json())  # {'ok': True, 'id': '...', 'url': '/f/...'}

# 数据库写入 / 读取 / 查询
requests.put(BASE + "/api/db/notes/n1", headers={**H, "Content-Type": "application/json"},
             json={"title": "hi", "n": 1})
print(requests.get(BASE + "/api/db/notes/n1", headers=H).json())
print(requests.post(BASE + "/api/db/notes/query",
                    headers={**H, "Content-Type": "application/json"},
                    json={"where": {"n": 1}}).json())
```

### 4.7 外站网页直接调用（CORS）

任何域名的网页都能直接 `fetch`：服务端返回 `Access-Control-Allow-Origin: *`，`OPTIONS` 预检返回 204 并允许 `X-API-Key, Authorization, Content-Type` 与 `GET POST PUT DELETE OPTIONS`。注意密钥会出现在前端代码里——**外站场景请用最小权限的 `perm` + `scope` 密钥**（例如只给 `4 + db/notes`）。

---

## 五、接口速查表

> 权限列 = 所需 `perm` 数值位（4 读 / 2 写 / 1 管理）；「公开」无需密钥；「任意」任意有效密钥。

### 文件

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/list?limit=&cursor=` | 4 | 文件列表 |
| GET | `/api/home?limit=100` | 4 | 聚合：统计 + 文件列表（管理台首屏只用它） |
| GET | `/api/info?id=` | 4 | 文件信息 |
| GET | `/f/<id>` | 公开 | 下载 / 预览，Range 206，`?dl=1` 强制下载 |
| POST | `/api/upload?name=文件名` | 2 | ≤25MB 直传（body=二进制） |
| POST | `/api/upload/init` | 2 | 分块上传第 1 步：`{"name","size","type"}` → `{id,chunk,parts}` |
| POST | `/api/upload/chunk?id=&i=` | 2 | 分块上传第 2 步：第 i 块二进制 |
| POST | `/api/upload/finish` | 2 | 分块上传第 3 步：`{"id","name","size","type","parts"}` |
| POST | `/api/update` | 2 | `{"id","name?","c?","content?"}` 改名 / MIME / 在线覆盖文本 |
| POST | `/api/copy` | 2 | `{"id","name?"}` 复制文件 |
| POST | `/api/delete` | 2 | `{"ids":[...]}` 批量删除（≤100） |
| GET | `/api/stats` | 任意 | 用量 / 请求 / CPU / KV / 数据库 / 空间规划 |

### 数据库

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/db` | 4 | 集合列表（只显示有权限的集合） |
| POST | `/api/db` | 2 | `{"name","note?"}` 新建集合 |
| DELETE | `/api/db/<col>` | 1 | 删除集合及全部文档 |
| POST | `/api/db/<col>/rename` | 2 | `{"to":"新名字"}` 集合改名（文档一起搬） |
| POST | `/api/db/<col>/copy` | 2 | `{"to":"新名字"}` 复制集合（含全部文档） |
| GET | `/api/db/<col>?limit=&offset=` | 4 | 文档列表（按更新时间倒序） |
| GET | `/api/db/<col>/<id>` | 4 | 读文档 |
| PUT | `/api/db/<col>/<id>` | 2 | 写 / 覆盖文档（≤256KB） |
| DELETE | `/api/db/<col>/<id>` | 2 | 删文档 |
| POST | `/api/db/<col>/batch-delete` | 2 | `{"ids":[...]}` 批量删文档（≤200） |
| POST | `/api/db/<col>/query` | 4 | `{"where":{"字段":值},"limit":50}` 等值查询 |

### 管理

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET / POST / DELETE | `/api/keys`（DELETE 加 `?id=`） | 1（scope `*`） | 子密钥列表 / 创建 / 吊销 |
| POST | `/api/migrate` | 1（scope `*`） | KV → R2 迁移（分批，返回 more） |
| POST | `/api/maintenance` | 1（scope `*`） | 系统键迁移、清理过期日志、清理孤儿分块 |
| GET | `/api/verify` | 任意 | 查当前密钥的 label / perm / scope / perms |

---

## 六、数据分区与空间规划

| 数据 | 位置 | 容量 / 规则 |
|---|---|---|
| 文件 | KV 前缀 `f:`（元数据 + ≤25MB 内容）；>25MB 拆到 `p:` 分块 | KV 共 1GB；预留 32MB 系统区；文件区软上限 = 可分配 × 75%（只提醒），硬上限 = 可分配（超出 507） |
| 密钥 | KV 前缀 `k:`（sha256 哈希 + 备注 + 权限） | 同上 |
| 系统数据 | KV 前缀 `sys:`（`sys:stat` 统计、`sys:rq:<日期>` 请求日志，日志留 7 天） | 同上 |
| 数据库 | D1 `cfvault-db`（表 `collections` / `docs`） | 5GB |
| 对象存储（可选） | 绑定 R2 桶 `FILES` | 绑定后新文件自动写 R2；`POST /api/migrate` 每批 6 个迁移旧文件 |

平台免费额度参考：Workers 100,000 请求/天、KV 写入 1,000/天、KV 读取 100,000/天。`GET /api/stats` 的 `space` 字段会实时给出这些数据。

---

## 七、自部署（可选）

如果你想在自己的 Cloudflare 账号上复刻一份：

```bash
# 1) 创建 KV 命名空间和 D1 数据库
npx wrangler kv namespace create VAULT
npx wrangler kv namespace create PROXY_KV     # 可选：读取同账号代理统计
npx wrangler d1 create cfvault-db

# 2) 写入 wrangler.toml（把 id 换成上一步返回的）
```

```toml
name = "cfvault"
pages_build_output_dir = "public"
compatibility_date = "2024-09-23"

[[kv_namespaces]]
binding = "VAULT"
id = "<你的 KV id>"

[[d1_databases]]
binding = "DB"
database_name = "cfvault-db"
database_id = "<你的 D1 id>"
```

```sql
-- schema.sql（也可以不手动执行：首次调用 /api/db 会自动建表）
CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY, note TEXT DEFAULT '', created INTEGER);
CREATE TABLE IF NOT EXISTS docs (
  col TEXT NOT NULL, id TEXT NOT NULL, j TEXT NOT NULL,
  created INTEGER, updated INTEGER, PRIMARY KEY (col, id)
);
CREATE INDEX IF NOT EXISTS idx_docs_col_updated ON docs (col, updated DESC);
```

```bash
# 3) 设置 master 密钥（Cloudflare Pages 项目的环境变量，或 wrangler secret）
#    MASTER_KEY = cvm_xxxxxxxxxxxxxxxxxxxxxxxx

# 4) 部署
npx wrangler pages deploy --project-name=cfvault --branch=main
```

> 密钥 `MASTER_KEY` 只存在服务端环境变量里，不会写进代码或仓库。

---

## 八、错误码与注意事项

| 状态码 | 含义 |
|---|---|
| 200 / 206 | 成功 / Range 部分内容 |
| 400 | 参数不合法（集合名、文档 id、perm 超出 0-7、scope 不合法等） |
| 401 | 缺少或无效密钥 |
| 403 | 权限不够（`error` 里会写明缺哪种权限） |
| 404 / 405 | 不存在 / 方法不支持 |
| 413 / 416 / 507 | 太大（直传 >25MB、文档 >256KB）/ Range 不合法 / 空间不足 |
| 500 / 503 | 服务端错误 / 服务未启用（如 D1 未绑定） |

**注意事项**

- 子密钥只在创建时显示一次，请立刻保存；服务端只存 sha256 哈希。
- 密钥吊销后立即失效；`perm=0` 可用于「暂停」某个密钥。
- 外站网页调用时不要把 `perm 7 + scope *` 的密钥写进前端代码。
- 公开外链 `/f/<id>` 不带任何权限，拿到链接的人都能访问——敏感文件请勿公开传播链接。

---

## 九、更新日志

| 版本 | 日期 | 内容 |
|---|---|---|
| v1.7 | 2026-12-22 | **管理台 UI 重设计**：深浅主题、预览弹窗、搜索/排序/网格视图、拖拽上传+进度+取消、快捷键、选择条、DB 文档过滤/条件查询/加载更多/复制 JSON、JSON 格式化；**性能**：页面 ETag/304、`/api/home` 带 perms、请求日志单 KV 读、DB 加载节流 |
| v1.6 | 2026-12-22 | **数值权限（0-7）+ 所属范围（`*` / `files` / `db` / `db/<集合>`）**；管理台密钥弹窗改为数值 + 范围选择；`/docs` 重写为简明版；旧 role / perms 写法继续兼容 |
| v1.5 | 2026-12-22 | 管理台新增「🗄 数据库」标签页（集合改名/复制/删除、文档新建/在线编辑/批量删）；文件类型徽章、多选批量删除、复制文件、在线编辑、信息面板；全部删除加确认；新增 `/api/copy`、`/api/info`、`/api/update content`、DB `rename/copy/batch-delete`；移除歧义的 `POST /api/db/<col>`；`/f/` 缓存改 60s + ETag 304 |
| v1.4 | 2026-12-22 | API 权限细分（perms 权限串，v1.6 起简化为数值） |
| v1.3 | 2026-12-22 | CORS 全开 + `/docs` 文档页 + D1 数据库服务 + 数据分区/空间规划 + 维护接口；集中管理台接入 |
| v1.2 | 2026-12-22 | R2 自动适配（双读回退 / 一键迁移）+ 集中管理台 CF Hub |
| v1.1 | 2026-12-22 | 分块上传：≤25MB 直传，>25MB 分 20MB 块（单文件上限 100MB） |
| v1.0 | 2026-12-22 | 单文件 Worker：上传/列表/改名/删除/外链/Range/统计/子密钥 |

---

*本文档由 Operit 助手整理；如需更新请同步修改 `README.md` 与线上 `/docs` 页面。*
