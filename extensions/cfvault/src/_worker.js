/**
 * CF Vault — Cloudflare Pages + KV 文件存储服务 v1.0
 *
 * 功能：
 *   - 上传 / 改名 / 改类型 / 删除 都要 API 密钥（X-API-Key 或 Bearer）
 *   - 外链：GET /f/<id> 公开可下载（支持 Range，视频可拖进度条；?dl=1 强制下载）
 *   - 密钥管理：master 密钥（env.MASTER_KEY）可创建/吊销子密钥（write / read）
 *   - 前端：单页管理界面（登录、拖拽上传、搜索、复制链接/Markdown、密钥管理）
 *
 * 存储：
 *   - KV 绑定 VAULT（免费版 1GB，单值 25MB）
 *   - 如果之后启用了 R2 并绑定为 FILES，会自动改用 R2 存文件内容（KV 只存索引）
 */

const DIRECT_MAX = 25 * 1024 * 1024;  // 单次直传上限（KV 单值 25MiB）
const CHUNK_SIZE = 20 * 1024 * 1024;  // 分块上传的块大小（留余量）
const MAX_FILE = 100 * 1024 * 1024;   // 分块后单文件上限 100MB
const CHUNK_PREFIX = 'p:';            // 分块 KV key：p:<id>:<i>
const RQ_PREFIX = 'sys:rq:';           // 每日请求日志：sys:rq:<YYYY-MM-DD> -> {n, cpu}
const REQ_LIMIT = 100000;             // Workers 免费版每日请求上限
const KV_WRITES_LIMIT = 1000;         // KV 免费版每日写入上限
const CPU_MS_LIMIT = 10;              // Workers 免费版单次 CPU 上限（毫秒）
const MANIFEST_BODY = new TextEncoder().encode('{"m":1}');
const F_PREFIX = 'f:';                // 文件 KV key
const K_PREFIX = 'k:';               // 子密钥：k:<sha256(key)>
const STAT_KEY = 'stat:meta';        // 旧系统统计键（维护时搬到 sys:stat）
const SYS_STAT = 'sys:stat';         // 系统统计（新位置）
const FREE_QUOTA = 1024 * 1024 * 1024; // 1GB（KV 免费额度）

/* ---------------- 数据分区规划（zones） ---------------- */
/*
 *  KV（1GB 免费）分区：
 *   f:<id>          文件索引/元数据（文件区）
 *   p:<id>:<i>      大文件分块（文件区）
 *   k:<sha256>      子密钥（密钥区）
 *   sys:stat        系统统计
 *   sys:rq:<day>    每日请求/耗时日志（保留 7 天自动清理）
 *   db:<...>        预留（若用 KV 存数据库时用）
 *  D1（5GB 免费）：用户数据库（collections / docs 两张表）
 */
const ZONES = [
  { id: 'files', name: '文件区', where: 'KV 前缀 f:', desc: '文件元数据索引（名称/大小/类型/块数）' },
  { id: 'chunks', name: '分块区', where: 'KV 前缀 p:', desc: '>25MB 文件的内容分块（20MB/块）' },
  { id: 'keys', name: '密钥区', where: 'KV 前缀 k:', desc: '子密钥哈希 + 备注/角色' },
  { id: 'sys', name: '系统区', where: 'KV 前缀 sys:', desc: '统计 sys:stat、请求日志 sys:rq:<day>（预留 32MB）' },
  { id: 'db', name: '数据库区', where: 'D1: cfvault-db', desc: '用户文档数据库（collections / docs）' },
  { id: 'r2', name: '对象存储（可选）', where: 'R2 绑定 FILES', desc: '开通 R2 后自动接管文件内容' },
];
const SPACE = {
  kvReserve: 32 * 1024 * 1024,   // 系统区预留 32MB
  fileSoftRatio: 0.75,           // 文件区软上限（超了只是提醒，可借用剩余空间）
  dbTotal: 5 * 1024 * 1024 * 1024, // D1 免费 5GB
  rqDays: 7,                     // 请求日志保留天数
  docMax: 262144,                // 单文档最大 256KB
};

/* ---------------- 基础工具 ---------------- */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'X-API-Key,Authorization,Content-Type',
  'Access-Control-Max-Age': '86400',
};

function j(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
  });
}

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
  json: 'application/json', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'application/javascript; charset=utf-8', xml: 'application/xml',
  zip: 'application/zip', rar: 'application/x-rar-compressed', '7z': 'application/x-7z-compressed',
  gz: 'application/gzip', tar: 'application/x-tar', wasm: 'application/wasm',
};

function guessType(name) {
  const e = String(name || '').split('.').pop().toLowerCase();
  return MIME[e] || 'application/octet-stream';
}

function sanitizeName(n) {
  return String(n || '').replace(/[\u0000-\u001f]/g, '').replace(/[\\/]/g, '_').slice(0, 200) || 'file';
}

function makeId(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return randHex(8) + (m ? '.' + m[1].toLowerCase() : '');
}

/* ---------------- 权限：数值 perm（0-7）+ 所属范围 scope（Android/Unix 风格） ----------------
 * 数值位（可相加）：4 = 读 · 2 = 写 · 1 = 管理
 *   r(4)：看文件列表/文件信息；读数据库集合与文档
 *   w(2)：上传/编辑/复制/改名/删除文件；建集合/写删文档/批量删/集合改名/复制（写自动包含读）
 *   x(1)：删除集合；范围是「全部 *」时还能管密钥 + 迁移维护
 * 所属范围 scope：* 全部 · files 仅文件 · db 全部集合 · db/<集合> 单个集合
 * 旧写法（role: read/write，或 perms 字符串数组）仍完全兼容，内部统一转成内部权限串。
 */
const ALL_PERMS = ['files:read', 'files:write', 'db:read', 'db:write', 'db:drop', 'keys', 'maint'];
const ROLE_PERMS = {
  read: ['files:read', 'db:read'],
  write: ['files:read', 'files:write', 'db:read', 'db:write'],
  master: ['*'],
};

function normalizePerms(list) {
  const out = [];
  const add = (x) => { if (out.indexOf(x) < 0) out.push(x); };
  for (const raw of (Array.isArray(list) ? list : [])) {
    const x = String(raw || '').trim();
    if (!x) continue;
    if (x === '*') return ['*'];
    if (ALL_PERMS.indexOf(x) >= 0) add(x);
    else if (/^db:[A-Za-z0-9_-]{1,40}:(read|write|drop)$/.test(x)) add(x);
  }
  if (out.indexOf('files:write') >= 0) add('files:read');
  if (out.indexOf('db:write') >= 0) add('db:read');
  for (const x of out.slice()) {
    const m = /^db:([A-Za-z0-9_-]{1,40}):write$/.exec(x);
    if (m) add('db:' + m[1] + ':read');
  }
  return out;
}

/* 数值权限 + 所属范围 → 内部权限串 */
function validScope(sc) {
  return sc === '*' || sc === 'files' || sc === 'db' || /^db\/[A-Za-z0-9_-]{1,40}$/.test(sc);
}
function permToPerms(perm, scope) {
  const b = Math.max(0, Math.min(7, Number(perm) || 0));
  const r = !!(b & 4), w = !!(b & 2), x = !!(b & 1);
  const sc = String(scope || '*');
  const out = [];
  if (sc === '*' || sc === '') {
    if (r) out.push('files:read');
    if (w) out.push('files:write');
    if (r) out.push('db:read');
    if (w) out.push('db:write');
    if (x) out.push('db:drop', 'keys', 'maint');
  } else if (sc === 'files') {
    if (r) out.push('files:read');
    if (w) out.push('files:write');
  } else if (sc === 'db') {
    if (r) out.push('db:read');
    if (w) out.push('db:write');
    if (x) out.push('db:drop');
  } else if (sc.indexOf('db/') === 0) {
    const col = sc.slice(3);
    if (r) out.push('db:' + col + ':read');
    if (w) out.push('db:' + col + ':write');
    if (x) out.push('db:' + col + ':drop');
  }
  return normalizePerms(out);
}

function roleOfPerms(perms) {
  if (perms.indexOf('*') >= 0) return 'master';
  const hasFilesWrite = perms.indexOf('files:write') >= 0;
  const hasDbWrite = perms.indexOf('db:write') >= 0 || perms.some((x) => /^db:.*:write$/.test(x));
  const extra = perms.indexOf('keys') >= 0 || perms.indexOf('maint') >= 0 || perms.indexOf('db:drop') >= 0;
  if (!hasFilesWrite && !hasDbWrite && !extra) return 'read';
  if (hasFilesWrite && hasDbWrite && !extra) return 'write';
  return 'custom';
}

function can(a, perm, col) {
  if (!a || !a.ok) return false;
  const ps = a.perms || [];
  if (ps.indexOf('*') >= 0 || ps.indexOf(perm) >= 0) return true;
  if (col && perm.indexOf('db:') === 0) {
    const act = perm.slice(3);   // read / write / drop
    if (ps.indexOf('db:' + col + ':' + act) >= 0) return true;
    if (act === 'read' && ps.indexOf('db:' + col + ':write') >= 0) return true;
  }
  return false;
}

/* 受限集合键（db:<col>:read/write）能看到哪些集合 */
function dbScopedCols(a) {
  const out = [];
  for (const x of ((a && a.perms) || [])) {
    const m = /^db:([A-Za-z0-9_-]{1,40}):(read|write)$/.exec(x);
    if (m && out.indexOf(m[1]) < 0) out.push(m[1]);
  }
  return out;
}

/* ---------------- 鉴权 ---------------- */

async function auth(request, env) {
  let raw = request.headers.get('x-api-key') || '';
  if (!raw) {
    const au = request.headers.get('authorization') || '';
    if (/^Bearer\s+/i.test(au)) raw = au.replace(/^Bearer\s+/i, '').trim();
  }
  if (!raw) return { ok: false };
  if (env.MASTER_KEY && raw === env.MASTER_KEY) return { ok: true, role: 'master', label: 'master key', hash: 'master', perms: ['*'], perm: 7, scope: '*' };
  try {
    const h = await sha256Hex(raw);
    const rec = await env.VAULT.get(K_PREFIX + h, { type: 'json' });
    if (rec) {
      let perm = null, scope = null, perms;
      if (rec.perm != null) {
        perm = Math.max(0, Math.min(7, Number(rec.perm) || 0));
        scope = rec.scope || '*';
        perms = permToPerms(perm, scope);
      } else {
        perms = normalizePerms(Array.isArray(rec.perms) && rec.perms.length ? rec.perms : (ROLE_PERMS[rec.role] || ROLE_PERMS.write));
      }
      return { ok: true, role: rec.role || roleOfPerms(perms), label: rec.label || '', hash: h, perms, perm, scope };
    }
  } catch { /* ignore */ }
  return { ok: false };
}

/* ---------------- 存储适配（KV 默认 / R2 可选） ---------------- */

function useR2(env) { return !!(env && env.FILES); }

async function storePut(env, id, buf, meta) {
  if (useR2(env)) {
    await env.FILES.put(id, buf, {
      httpMetadata: { contentType: meta.c || 'application/octet-stream' },
      customMetadata: { n: meta.n || id, t: String(meta.t || Date.now()), s: String(meta.s || buf.byteLength || 0), p: String(meta.p || 0), cs: String(meta.cs || 0) },
    });
    return;
  }
  await env.VAULT.put(F_PREFIX + id, buf, { metadata: meta });
}

async function storeGet(env, id) {
  if (useR2(env)) {
    const obj = await env.FILES.get(id);
    if (obj) {
      const buf = await obj.arrayBuffer();
      const cm = obj.customMetadata || {};
      return { buf, meta: { n: cm.n || id, c: (obj.httpMetadata && obj.httpMetadata.contentType) || guessType(id), t: Number(cm.t) || 0, s: Number(cm.s) || buf.byteLength, p: Number(cm.p) || 0, cs: Number(cm.cs) || 0 } };
    }
    // R2 未命中 → 继续回退读 KV（旧文件 / 尚未迁移）
  }
  const r = await env.VAULT.getWithMetadata(F_PREFIX + id, { type: 'arrayBuffer' });
  if (!r || r.value == null) return null;
  return { buf: r.value, meta: r.metadata || {} };
}

async function storeDel(env, id) {
  if (useR2(env)) { try { await env.FILES.delete(id); } catch { /* ignore */ } }
  try { await env.VAULT.delete(F_PREFIX + id); } catch { /* ignore */ }
}

async function storeList(env, cursor, limit) {
  if (useR2(env)) {
    // R2 为主：桶里已有的对象（含别的项目/手工放进去的）直接纳管；KV 里未迁移的旧文件也一起列出来
    const [r, kv] = await Promise.all([
      env.FILES.list({ cursor, limit: limit || 100 }),
      env.VAULT.list({ prefix: F_PREFIX, limit: 100 }).catch(() => ({ keys: [] })),
    ]);
    const files = [];
    const seen = {};
    for (const o of (r.objects || [])) {
      if (String(o.key).startsWith(CHUNK_PREFIX)) continue;   // 分块临时对象不当作文件
      const cm = o.customMetadata || {};
      files.push({
        id: o.key,
        n: cm.n || o.key,
        s: Number(o.size) || 0,
        c: (o.httpMetadata && o.httpMetadata.contentType) || guessType(o.key),
        t: Number(cm.t) || (Date.parse(o.uploaded) || 0),
        p: Number(cm.p) || 0,
      });
      seen[o.key] = 1;
    }
    for (const k of (kv.keys || [])) {
      const id = k.name.slice(F_PREFIX.length);
      if (seen[id]) continue;
      const md = k.metadata || {};
      files.push({ id, n: md.n || id, s: md.s || 0, c: md.c || guessType(id), t: md.t || 0, p: Number(md.p) || 0 });
    }
    return { files, cursor: r.truncated ? r.cursor : '', done: !r.truncated };
  }
  const r = await env.VAULT.list({ prefix: F_PREFIX, cursor, limit: limit || 100 });
  return {
    files: (r.keys || []).map((k) => {
      const md = k.metadata || {};
      return { id: k.name.slice(F_PREFIX.length), n: md.n || k.name.slice(F_PREFIX.length), s: md.s || 0, c: md.c || '', t: md.t || 0, p: Number(md.p) || 0 };
    }),
    cursor: r.cursor || '',
    done: r.list_complete !== false,
  };
}

async function storeStat(env) {
  for (const k of [SYS_STAT, STAT_KEY]) {
    try {
      const s = await env.VAULT.get(k, { type: 'json' });
      if (s && typeof s.count === 'number') return s;
    } catch { /* ignore */ }
  }
  // 首次（或丢失）：遍历重建
  let count = 0, bytes = 0, cursor = '';
  for (let i = 0; i < 50; i++) {
    const r = await storeList(env, cursor || undefined, 100);
    for (const f of r.files) { count++; bytes += Number(f.s) || 0; }
    if (r.done) break;
    cursor = r.cursor;
  }
  const s = { count, bytes, wd: 0, wdDay: curDay() };
  try { await env.VAULT.put(SYS_STAT, JSON.stringify(s)); } catch { /* ignore */ }
  return s;
}

async function bumpStat(env, dc, db, dw) {
  const s = await storeStat(env);
  const day = curDay();
  const n = {
    count: Math.max(0, s.count + dc),
    bytes: Math.max(0, s.bytes + db),
    wd: (s.wdDay === day ? (Number(s.wd) || 0) : 0) + (dw == null ? 2 : dw),
    wdDay: day,
  };
  try { await env.VAULT.put(SYS_STAT, JSON.stringify(n)); } catch { /* ignore */ }
  return n;
}

/* ---------------- 请求 / CPU / 用量统计 ---------------- */

function curDay() { return new Date().toISOString().slice(0, 10); }

let rqMem = { day: '', n: 0, cpu: 0 };
let rqFlushedAt = 0;

/* 每个请求累加（内存），每 5 分钟或累计 20 次请求才写一次 KV（省 KV 写额度） */
function trackRequest(env, ctx, ms) {
  const day = curDay();
  if (rqMem.day !== day) rqMem = { day, n: 0, cpu: 0 };
  rqMem.n++;
  rqMem.cpu += Math.max(0, Math.min(60000, Number(ms) || 0));
  const now = Date.now();
  if (now - rqFlushedAt < 300000 && rqMem.n < 20) return;
  rqFlushedAt = now;
  const snap = { day: rqMem.day, n: rqMem.n, cpu: rqMem.cpu };
  rqMem = { day: rqMem.day, n: 0, cpu: 0 };
  const pr = (async () => {
    try {
      const key = RQ_PREFIX + snap.day;
      const prev = (await env.VAULT.get(key, { type: 'json' })) || {};
      const out = { n: (Number(prev.n) || 0) + snap.n, cpu: Math.round((Number(prev.cpu) || 0) + snap.cpu) };
      await env.VAULT.put(key, JSON.stringify(out));
    } catch { /* ignore */ }
  })();
  try { if (ctx && ctx.waitUntil) ctx.waitUntil(pr); } catch { /* ignore */ }
}

async function buildStats(env) {
  const s = await storeStat(env);
  const day = curDay();
  let rq = { n: 0, cpu: 0 };
  try {
    const rr = (await env.VAULT.get(RQ_PREFIX + day, { type: 'json' })) || (await env.VAULT.get('rq:' + day, { type: 'json' }));
    if (rr) { rq.n += Number(rr.n) || 0; rq.cpu += Number(rr.cpu) || 0; }
  } catch { /* ignore */ }
  if (rqMem.day === day) { rq.n += rqMem.n; rq.cpu += rqMem.cpu; }
  let proxyToday = 0;
  try {
    if (env.PROXY_KV) {
      const ps = await env.PROXY_KV.get('stats:' + day, { type: 'json' });
      if (ps) proxyToday = Number(ps.total) || 0;
    }
  } catch { /* ignore */ }
  const used = rq.n + proxyToday;
  const bytes = Number(s.bytes) || 0;
  const dbi = await dbStats(env);
  const allocatable = Math.max(0, FREE_QUOTA - SPACE.kvReserve);
  return {
    count: Number(s.count) || 0,
    bytes,
    quota: FREE_QUOTA,
    left: Math.max(0, FREE_QUOTA - bytes),
    maxFile: MAX_FILE,
    directMax: DIRECT_MAX,
    chunk: CHUNK_SIZE,
    storage: useR2(env) ? 'r2' : 'kv',
    r2: useR2(env),
    day,
    requests: { today: rq.n, proxyToday, used, limit: REQ_LIMIT, left: Math.max(0, REQ_LIMIT - used) },
    cpu: { todayMs: Math.round(rq.cpu), limitMs: CPU_MS_LIMIT, avgMs: rq.n ? Math.round(rq.cpu / rq.n) : 0 },
    kv: { writesToday: s.wdDay === day ? (Number(s.wd) || 0) : 0, writesLimit: KV_WRITES_LIMIT },
    db: dbi,
    space: {
      zones: ZONES,
      kv: {
        total: FREE_QUOTA,
        reserve: SPACE.kvReserve,
        allocatable,
        filesUsed: bytes,
        filesSoft: Math.round(allocatable * SPACE.fileSoftRatio),
        filesHard: allocatable,
        filesLeft: Math.max(0, allocatable - bytes),
      },
      db: { backend: env.DB ? 'd1' : 'none', total: SPACE.dbTotal, used: dbi.bytes, left: Math.max(0, SPACE.dbTotal - dbi.bytes) },
      retention: { rqDays: SPACE.rqDays },
    },
  };
}

/* ---------------- 分块存储（>25MB 文件） ---------------- */

async function chunkPut(env, id, i, buf) {
  if (useR2(env)) { await env.FILES.put(CHUNK_PREFIX + id + ':' + i, buf); return; }
  await env.VAULT.put(CHUNK_PREFIX + id + ':' + i, buf, { metadata: { s: buf.byteLength, t: Date.now() } });
}

async function chunkHead(env, id, i) {
  if (useR2(env)) {
    const o = await env.FILES.head(CHUNK_PREFIX + id + ':' + i);
    if (o) return Number(o.size) || 0;
  }
  const r = await env.VAULT.getWithMetadata(CHUNK_PREFIX + id + ':' + i, { type: 'stream' });
  if (!r || r.value == null) return -1;
  try { r.value.cancel(); } catch { /* ignore */ }
  return Number((r.metadata && r.metadata.s) || 0);
}

async function chunkGet(env, id, i) {
  if (useR2(env)) {
    const o = await env.FILES.get(CHUNK_PREFIX + id + ':' + i);
    if (o) return await o.arrayBuffer();
  }
  const r = await env.VAULT.get(CHUNK_PREFIX + id + ':' + i, { type: 'arrayBuffer' });
  return r || null;
}

async function chunkDel(env, id, i) {
  if (useR2(env)) { try { await env.FILES.delete(CHUNK_PREFIX + id + ':' + i); } catch { /* ignore */ } }
  try { await env.VAULT.delete(CHUNK_PREFIX + id + ':' + i); } catch { /* ignore */ }
}

/* 读文件头（元数据）；分块文件不加载内容，buf 返回 null */
async function loadFileHead(env, id) {
  if (useR2(env)) {
    const o = await env.FILES.head(id);
    if (o) {
      const cm = o.customMetadata || {};
      const meta = {
        n: cm.n || id,
        c: (o.httpMetadata && o.httpMetadata.contentType) || guessType(id),
        t: Number(cm.t) || (Date.parse(o.uploaded) || 0),
        s: Number(cm.s) || Number(o.size) || 0,
        p: Number(cm.p) || 0,
        cs: Number(cm.cs) || 0,
      };
      if (meta.p > 1) return { meta, buf: null };
      const obj = await env.FILES.get(id);
      if (obj) return { meta, buf: await obj.arrayBuffer() };
    }
    // R2 未命中 → 回退 KV（旧文件 / 尚未迁移）
  }
  const r = await env.VAULT.getWithMetadata(F_PREFIX + id, { type: 'arrayBuffer' });
  if (!r || r.value == null) return null;
  const meta = r.metadata || {};
  if (Number(meta.p) > 1) return { meta, buf: null };
  return { meta, buf: r.value };
}

/* ---------------- 公开文件下载 ---------------- */

function contentDisposition(name, attachment) {
  const ascii = String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return (attachment ? 'attachment' : 'inline') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name || 'file');
}

function notFoundPage() {
  return new Response('<!doctype html><meta charset=utf-8><title>404</title><body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f5f7fb"><div style="text-align:center"><h1 style="color:#2563eb">404</h1><p>文件不存在或已被删除</p></div>', { status: 404, headers: { 'Content-Type': 'text/html;charset=UTF-8' } });
}

function parseRange(header, total) {
  if (!header || !/^bytes=/.test(header)) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, total - n);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2]));
  }
  if (isNaN(start) || isNaN(end) || start > end || start >= total) return 'invalid';
  return { start, end };
}

/* 分块文件的流式响应：按需读取命中的块（内存占用低，Range 只读需要的块） */
function chunkStream(env, id, parts, cs, start, end) {
  const i0 = Math.max(0, Math.floor(start / cs));
  const i1 = Math.min(parts - 1, Math.floor(end / cs));
  let i = i0;
  return new ReadableStream({
    async pull(controller) {
      try {
        if (i > i1) { controller.close(); return; }
        const idx = i++;
        const raw = await chunkGet(env, id, idx);
        if (!raw) { controller.error(new Error('missing chunk ' + idx)); return; }
        let b = new Uint8Array(raw);
        const lo = Math.max(0, start - idx * cs);
        const hi = Math.min(b.length, end - idx * cs + 1);
        if (lo > 0 || hi < b.length) b = b.subarray(lo, hi);
        if (b.length) controller.enqueue(b);
      } catch (e) { controller.error(e); }
    },
  });
}

async function serveFile(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return j({ ok: false, error: 'METHOD' }, 405);
  const id = decodeURIComponent(url.pathname.slice('/f/'.length));
  if (!id) return j({ ok: false, error: 'no id' }, 400);

  const head = await loadFileHead(env, id);
  if (!head) return notFoundPage();

  const md = head.meta || {};
  const name = md.n || id;
  const ct = md.c || guessType(name);
  const dl = url.searchParams.has('dl');
  const total = Number(md.s) || (head.buf ? head.buf.byteLength : 0);

  const headers = new Headers();
  headers.set('Content-Type', ct);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Disposition, ETag, Accept-Ranges');
  headers.set('Cache-Control', 'public, max-age=60');
  const etag = '"' + id.replace(/"/g, '') + '-' + total + '-' + String(md.t || 0) + '"';
  headers.set('ETag', etag);
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  headers.set('Content-Disposition', contentDisposition(name, dl));
  headers.set('X-Content-Type-Options', 'nosniff');

  const rng = parseRange(request.headers.get('range'), total);
  if (rng === 'invalid') return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + total } });

  if (head.buf) {
    if (rng) {
      headers.set('Content-Range', 'bytes ' + rng.start + '-' + rng.end + '/' + total);
      headers.set('Content-Length', String(rng.end - rng.start + 1));
      return new Response(request.method === 'HEAD' ? null : head.buf.slice(rng.start, rng.end + 1), { status: 206, headers });
    }
    headers.set('Content-Length', String(total));
    return new Response(request.method === 'HEAD' ? null : head.buf, { status: 200, headers });
  }

  // 分块文件
  const parts = Math.max(1, Number(md.p) || 1);
  const cs = Number(md.cs) || CHUNK_SIZE;
  const start = rng ? rng.start : 0;
  const end = rng ? rng.end : total - 1;
  if (rng) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
  headers.set('Content-Length', String(end - start + 1));
  const status = rng ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  return new Response(chunkStream(env, id, parts, cs, start, end), { status, headers });
}

/* ---------------- API ---------------- */

async function api(request, env, url) {
  const p = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method;
  const a = await auth(request, env);

  try {
    /* ---- 首页聚合（stats + list 一次返回，省一次请求） ---- */
    if (p === 'home' && method === 'GET') {
      if (!a.ok) return j({ ok: false, error: '密钥无效或缺失（请先登录）' }, 401);
      if (!can(a, 'files:read')) return j({ ok: false, error: '该密钥没有 文件·读 权限（perm 4）' }, 403);
      const limit = Math.min(200, Number(url.searchParams.get('limit')) || 100);
      const cursor = url.searchParams.get('cursor') || undefined;
      const res = await Promise.all([buildStats(env), storeList(env, cursor, limit)]);
      return j({ ok: true, role: a.role, label: a.label, perms: a.perms || [], perm: a.perm == null ? null : a.perm, scope: a.scope || null, stats: res[0], files: res[1].files, cursor: res[1].cursor, done: res[1].done });
    }

    /* ---- 数据库服务（D1 文档型 JSON，外站可 CORS 调用） ---- */
    if (p === 'db' || p.startsWith('db/')) {
      return await dbApi(request, env, url, a, p === 'db' ? '' : p.slice(3));
    }

    /* ---- 列表（任意有效密钥） ---- */
    if (p === 'list' && method === 'GET') {
      if (!a.ok) return j({ ok: false, error: '密钥无效或缺失（请先登录）' }, 401);
      if (!can(a, 'files:read')) return j({ ok: false, error: '该密钥没有 文件·读 权限（perm 4）' }, 403);
      const limit = Math.min(200, Number(url.searchParams.get('limit')) || 100);
      const cursor = url.searchParams.get('cursor') || undefined;
      const r = await storeList(env, cursor, limit);
      return j({ ok: true, files: r.files, cursor: r.cursor, done: r.done, role: a.role, perms: a.perms || [] });
    }

    /* ---- 上传 ---- */
    if (p === 'upload' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      const name = sanitizeName(url.searchParams.get('name') || 'file');
      const ct = request.headers.get('content-type') || guessType(name);
      const buf = await request.arrayBuffer();
      if (!buf || !buf.byteLength) return j({ ok: false, error: '空文件' }, 400);
      if (buf.byteLength > DIRECT_MAX) return j({ ok: false, error: '直传上限 ' + Math.round(DIRECT_MAX / 1048576) + 'MB，更大的文件请走分块上传' }, 413);
      const st0 = await storeStat(env);
      if ((Number(st0.bytes) || 0) + buf.byteLength > FREE_QUOTA) return j({ ok: false, error: '空间不足（剩余 ' + Math.max(0, FREE_QUOTA - (Number(st0.bytes) || 0)) + ' 字节）' }, 507);
      let id = url.searchParams.get('id') || makeId(name);
      id = String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || makeId(name);
      const meta = { n: name, s: buf.byteLength, c: ct, t: Date.now() };
      await storePut(env, id, buf, meta);
      await bumpStat(env, 1, buf.byteLength);
      return j({ ok: true, id, url: '/f/' + id, name, size: buf.byteLength, type: ct });
    }

    /* ---- 分块上传：init / chunk / finish ---- */
    if (p === 'upload/init' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const name = sanitizeName(b.name || 'file');
      const size = Number(b.size) || 0;
      const ct = String(b.type || '').slice(0, 120) || guessType(name);
      if (!size) return j({ ok: false, error: '空文件' }, 400);
      if (size > MAX_FILE) return j({ ok: false, error: '文件超过 ' + Math.round(MAX_FILE / 1048576) + 'MB 上限' }, 413);
      const st = await storeStat(env);
      if ((Number(st.bytes) || 0) + size > FREE_QUOTA) return j({ ok: false, error: '空间不足（剩余 ' + Math.max(0, FREE_QUOTA - (Number(st.bytes) || 0)) + ' 字节）' }, 507);
      let id = String(b.id || '') || makeId(name);
      id = String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || makeId(name);
      const parts = Math.ceil(size / CHUNK_SIZE);
      return j({ ok: true, id, chunk: CHUNK_SIZE, parts, name, size, type: ct, url: '/f/' + id });
    }

    if (p === 'upload/chunk' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      const id = String(url.searchParams.get('id') || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      const i = Number(url.searchParams.get('i'));
      if (!id || !Number.isInteger(i) || i < 0 || i > 1000) return j({ ok: false, error: 'bad id / index' }, 400);
      const buf = await request.arrayBuffer();
      if (!buf || !buf.byteLength) return j({ ok: false, error: '空分块' }, 400);
      if (buf.byteLength > DIRECT_MAX) return j({ ok: false, error: '分块过大' }, 413);
      await chunkPut(env, id, i, buf);
      return j({ ok: true, id, i, size: buf.byteLength });
    }

    if (p === 'upload/finish' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const id = String(b.id || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      const name = sanitizeName(b.name || 'file');
      const size = Number(b.size) || 0;
      const ct = String(b.type || '').slice(0, 120) || guessType(name);
      const parts = Number(b.parts) || Math.ceil(size / CHUNK_SIZE);
      if (!id || !size || parts < 1 || parts > 1000) return j({ ok: false, error: '参数错误' }, 400);
      if (size > MAX_FILE) return j({ ok: false, error: '文件过大' }, 413);
      let got = 0;
      for (let i = 0; i < parts; i++) {
        let sz = await chunkHead(env, id, i);
        for (let t = 0; sz < 0 && t < 2; t++) {
          await new Promise(function (r) { setTimeout(r, 300); });
          sz = await chunkHead(env, id, i);
        }
        if (sz < 0) return j({ ok: false, error: '第 ' + (i + 1) + ' 块未上传完成' }, 400);
        got += sz;
      }
      if (got !== size) return j({ ok: false, error: '分块大小不一致（' + got + ' != ' + size + '）' }, 400);
      const meta = { n: name, s: size, c: ct, t: Date.now(), p: parts, cs: CHUNK_SIZE };
      await storePut(env, id, MANIFEST_BODY, meta);
      await bumpStat(env, 1, size);
      return j({ ok: true, id, url: '/f/' + id, name, size, type: ct, parts });
    }

    /* ---- 修改（改名 / 改 content-type） ---- */
    if (p === 'update' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const id = String(b.id || '');
      if (!id) return j({ ok: false, error: 'missing id' }, 400);
      const got = await storeGet(env, id);
      if (!got) return j({ ok: false, error: '文件不存在' }, 404);
      const md = Object.assign({}, got.meta);
      if (b.name != null) md.n = sanitizeName(b.name);
      if (b.c != null) md.c = String(b.c).slice(0, 120);
      if (b.content != null) {
        // 在线编辑：用 UTF-8 文本覆盖文件内容（分块文件会被收敛成单块）
        const nb = new TextEncoder().encode(String(b.content));
        if (nb.byteLength > DIRECT_MAX) return j({ ok: false, error: '编辑内容超过 ' + Math.round(DIRECT_MAX / 1048576) + 'MB' }, 413);
        const oldS = Number(md.s) || 0;
        if (Number(md.p) > 1) {
          const parts = Number(md.p);
          for (let i = 0; i < parts; i++) { try { await chunkDel(env, id, i); } catch { /* ignore */ } }
          md.p = 0; md.cs = 0;
        }
        md.s = nb.byteLength;
        md.t = Date.now();
        await storePut(env, id, nb, md);
        const delta = nb.byteLength - oldS;
        if (delta) await bumpStat(env, 0, delta);
        return j({ ok: true, id, name: md.n, type: md.c, size: md.s, edited: true });
      }
      if (!(Number(md.p) > 1)) md.s = got.buf.byteLength;
      md.t = Date.now();
      await storePut(env, id, got.buf, md);
      return j({ ok: true, id, name: md.n, type: md.c, size: md.s, t: md.t });
    }

    /* ---- 复制文件（同内容新建一条，分块文件也支持） ---- */
    if (p === 'copy' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const id = String(b.id || '');
      if (!id) return j({ ok: false, error: 'missing id' }, 400);
      const got = await storeGet(env, id);
      if (!got) return j({ ok: false, error: '文件不存在' }, 404);
      const md = got.meta || {};
      const name = sanitizeName(b.name || md.n || id);
      const newId = makeId(name);
      const c = md.c || guessType(name);
      const total = Number(md.s) || (got.buf ? got.buf.byteLength : 0);
      const nmeta = { n: name, s: total, c, t: Date.now() };
      if (Number(md.p) > 1) {
        const parts = Number(md.p);
        for (let i = 0; i < parts; i++) {
          const cb = await chunkGet(env, id, i);
          if (!cb) return j({ ok: false, error: '源文件缺少第 ' + (i + 1) + ' 块' }, 500);
          await chunkPut(env, newId, i, cb);
        }
        nmeta.p = parts;
        nmeta.cs = Number(md.cs) || CHUNK_SIZE;
        await storePut(env, newId, MANIFEST_BODY, nmeta);
      } else {
        await storePut(env, newId, got.buf, nmeta);
      }
      await bumpStat(env, 1, total);
      return j({ ok: true, id: newId, url: '/f/' + newId, name, size: total, type: c, parts: nmeta.p || 0 });
    }

    /* ---- 文件信息 ---- */
    if (p === 'info' && method === 'GET') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:read')) return j({ ok: false, error: '该密钥没有 文件·读 权限（perm 4）' }, 403);
      const id = String(url.searchParams.get('id') || '');
      if (!id) return j({ ok: false, error: 'missing id' }, 400);
      const head = await loadFileHead(env, id);
      if (!head) return j({ ok: false, error: '文件不存在' }, 404);
      const md = head.meta || {};
      return j({
        ok: true,
        id,
        n: md.n || id,
        s: Number(md.s) || (head.buf ? head.buf.byteLength : 0),
        c: md.c || guessType(id),
        t: Number(md.t) || 0,
        p: Number(md.p) || 0,
        cs: Number(md.cs) || 0,
        storage: useR2(env) ? 'r2' : 'kv',
        url: '/f/' + id,
      });
    }

    /* ---- 删除 ---- */
    if (p === 'delete' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'files:write')) return j({ ok: false, error: '该密钥没有 文件·写 权限（perm 2/6）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const ids = Array.isArray(b.ids) ? b.ids : (b.id ? [b.id] : []);
      if (!ids.length) return j({ ok: false, error: 'missing ids' }, 400);
      let n = 0, bytes = 0;
      for (const id0 of ids.slice(0, 100)) {
        const id = String(id0);
        const got = await storeGet(env, id).catch(() => null);
        if (got) {
          const md = got.meta || {};
          bytes += Number(md.s) || (got.buf ? got.buf.byteLength : 0) || 0;
          const parts = Number(md.p) || 0;
          if (parts > 1) {
            for (let i = 0; i < parts; i++) { try { await chunkDel(env, id, i); } catch { /* ignore */ } }
          }
        }
        await storeDel(env, id);
        n++;
      }
      await bumpStat(env, -n, -bytes);
      return j({ ok: true, deleted: n });
    }

    /* ---- 统计 ---- */
    if (p === 'stats' && method === 'GET') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      const s = await buildStats(env);
      s.ok = true; s.role = a.role; s.label = a.label; s.perms = a.perms; s.perm = a.perm == null ? null : a.perm; s.scope = a.scope || null;
      return j(s);
    }

    /* ---- KV → R2 迁移（仅 master；需已绑定 R2=FILES） ---- */
    if (p === 'migrate' && (method === 'POST' || method === 'GET')) {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'maint')) return j({ ok: false, error: '该密钥没有 管理 权限（迁移，需要 perm 1/7）' }, 403);
      if (!useR2(env)) return j({ ok: false, error: '尚未绑定 R2（FILES）：先在 Cloudflare 控制台开通 R2，并把桶绑定到 cfvault 的 FILES' }, 400);
      const lr = await env.VAULT.list({ prefix: F_PREFIX, limit: 100 });
      const keys = lr.keys || [];
      const batch = keys.slice(0, 6);
      let moved = 0, failed = 0, bytes = 0;
      const errs = [];
      for (const k of batch) {
        const id = k.name.slice(F_PREFIX.length);
        const md = k.metadata || {};
        try {
          if (Number(md.p) > 1) {
            const parts = Number(md.p);
            for (let i = 0; i < parts; i++) {
              const cb = await env.VAULT.get(CHUNK_PREFIX + id + ':' + i, { type: 'arrayBuffer' });
              if (cb == null) throw new Error('missing chunk ' + i);
              await env.FILES.put(CHUNK_PREFIX + id + ':' + i, cb);
            }
            const man = await env.VAULT.get(F_PREFIX + id, { type: 'arrayBuffer' });
            await storePut(env, id, man == null ? MANIFEST_BODY : man, md);
            for (let i = 0; i < parts; i++) { try { await env.VAULT.delete(CHUNK_PREFIX + id + ':' + i); } catch { /* ignore */ } }
          } else {
            const buf = await env.VAULT.get(F_PREFIX + id, { type: 'arrayBuffer' });
            if (buf == null) throw new Error('missing value');
            await storePut(env, id, buf, md);
          }
          await env.VAULT.delete(F_PREFIX + id);
          moved++;
          bytes += Number(md.s) || 0;
        } catch (e) {
          failed++;
          if (errs.length < 3) errs.push(id + ': ' + String(e && e.message || e));
        }
      }
      return j({ ok: true, backend: 'r2', total: keys.length, moved, failed, bytes, more: keys.length > batch.length, errs });
    }

    /* ---- 数据维护：旧系统键迁移 sys: / 清理过期日志 / 清理孤儿分块（仅 master） ---- */
    if (p === 'maintenance' && (method === 'POST' || method === 'GET')) {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'maint')) return j({ ok: false, error: '该密钥没有 管理 权限（维护，需要 perm 1/7）' }, 403);
      const rep = { migrated: [], pruned: 0, orphans: [], errors: [] };
      try {
        const legacy = await env.VAULT.get(STAT_KEY, { type: 'json' });
        if (legacy && typeof legacy.count === 'number') {
          await env.VAULT.put(SYS_STAT, JSON.stringify(legacy));
          await env.VAULT.delete(STAT_KEY);
          rep.migrated.push('stat:meta -> sys:stat');
        }
      } catch (e) { rep.errors.push('stat: ' + String(e && e.message || e)); }
      const cutoff = new Date(Date.now() - SPACE.rqDays * 86400000).toISOString().slice(0, 10);
      try {
        const r = await env.VAULT.list({ prefix: 'rq:', limit: 100 });
        for (const k of (r.keys || [])) {
          const day = k.name.slice(3);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          if (day < cutoff) { await env.VAULT.delete(k.name); rep.pruned++; continue; }
          const v = await env.VAULT.get(k.name);
          if (v != null) {
            const prev = (await env.VAULT.get(SYS_RQ_PREFIX + day, { type: 'json' })) || {};
            const cur = JSON.parse(v);
            const out = { n: (Number(prev.n) || 0) + (Number(cur.n) || 0), cpu: Math.round((Number(prev.cpu) || 0) + (Number(cur.cpu) || 0)) };
            await env.VAULT.put(SYS_RQ_PREFIX + day, JSON.stringify(out));
            await env.VAULT.delete(k.name);
            rep.migrated.push(k.name + ' -> ' + SYS_RQ_PREFIX + day);
          }
        }
      } catch (e) { rep.errors.push('rq: ' + String(e && e.message || e)); }
      try {
        const r = await env.VAULT.list({ prefix: SYS_RQ_PREFIX, limit: 100 });
        for (const k of (r.keys || [])) {
          const day = k.name.slice(SYS_RQ_PREFIX.length);
          if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) { await env.VAULT.delete(k.name); rep.pruned++; }
        }
      } catch (e) { rep.errors.push('sys:rq: ' + String(e && e.message || e)); }
      try {
        const r = await env.VAULT.list({ prefix: CHUNK_PREFIX, limit: 1000 });
        const groups = {};
        for (const k of (r.keys || [])) {
          const i = k.name.lastIndexOf(':');
          if (i < 0) continue;
          const id = k.name.slice(CHUNK_PREFIX.length, i);
          const md = k.metadata || {};
          if (!groups[id]) groups[id] = { keys: [], newest: 0 };
          groups[id].keys.push(k.name);
          groups[id].newest = Math.max(groups[id].newest, Number(md.t) || 0);
        }
        let checked = 0;
        for (const id of Object.keys(groups)) {
          if (checked >= 30) break;
          checked++;
          if (Date.now() - groups[id].newest < 3600000) continue;   // 1 小时内的分块可能正在上传，不动
          const ex = await fileExists(env, id);
          if (ex) continue;
          for (const key of groups[id].keys) { await env.VAULT.delete(key); rep.orphans.push(key); }
        }
      } catch (e) { rep.errors.push('chunks: ' + String(e && e.message || e)); }
      return j({ ok: true, migrated: rep.migrated, pruned: rep.pruned, orphans: rep.orphans.length, orphanKeys: rep.orphans.slice(0, 20), errors: rep.errors, retentionDays: SPACE.rqDays });
    }

    /* ---- 密钥管理（仅 master） ---- */
    if (p === 'keys' && method === 'GET') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'keys')) return j({ ok: false, error: '该密钥没有 管理 权限（密钥管理，需要 perm 1/7）' }, 403);
      const r = await env.VAULT.list({ prefix: K_PREFIX, limit: 100 });
      const keys = (r.keys || []).map((k) => {
        const md = k.metadata || {};
        return { id: k.name.slice(K_PREFIX.length), label: md.label || '', role: md.role || 'write', perms: md.perms || normalizePerms(ROLE_PERMS[md.role || 'write']), perm: md.perm == null ? null : Number(md.perm), scope: md.scope || null, created: md.created || 0 };
      }).sort((x, y) => (y.created || 0) - (x.created || 0));
      return j({ ok: true, keys });
    }
    if (p === 'keys' && method === 'POST') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'keys')) return j({ ok: false, error: '该密钥没有 管理 权限（创建子密钥，需要 perm 1/7）' }, 403);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const label = String(b.label || '未命名').slice(0, 40);
      /* 新写法：perm = 0-7 数值权限（4读 2写 1管理 可相加），scope = * / files / db / db/<集合>
       * 兼容旧写法：role: read/write，或 perms: ["files:write", ...] */
      let perm = null, scope = null, perms;
      if (b.perm != null) {
        perm = Number(b.perm);
        if (!Number.isInteger(perm) || perm < 0 || perm > 7) return j({ ok: false, error: 'perm 必须是 0-7 的整数（4 读 · 2 写 · 1 管理，可相加）' }, 400);
        scope = String(b.scope || '*').trim() || '*';
        if (!validScope(scope)) return j({ ok: false, error: 'scope 只能是 *、files、db 或 db/<集合名>' }, 400);
        perms = permToPerms(perm, scope);
      } else if (Array.isArray(b.perms) && b.perms.length) {
        perms = normalizePerms(b.perms);
      } else {
        perm = b.role === 'read' ? 4 : 6;
        scope = '*';
        perms = permToPerms(perm, scope);
      }
      if (!perms.length && perm !== 0) return j({ ok: false, error: '没有有效权限：用 perm（0-7）+ scope（*/files/db/db/<集合>），或旧的 role / perms' }, 400);
      const role = roleOfPerms(perms);
      const key = 'cv_' + randHex(24);
      const h = await sha256Hex(key);
      const rec = { label, role, perms, created: Date.now() };
      if (perm != null) { rec.perm = perm; rec.scope = scope || '*'; }
      await env.VAULT.put(K_PREFIX + h, JSON.stringify(rec), { metadata: rec });
      return j({ ok: true, key, id: h, label, role, perms, perm, scope });
    }
    if (p === 'keys' && method === 'DELETE') {
      if (!a.ok) return j({ ok: false, error: '需要密钥' }, 401);
      if (!can(a, 'keys')) return j({ ok: false, error: '该密钥没有 管理 权限（吊销子密钥，需要 perm 1/7）' }, 403);
      const id = url.searchParams.get('id') || '';
      if (!/^[a-f0-9]{64}$/.test(id)) return j({ ok: false, error: 'bad id' }, 400);
      await env.VAULT.delete(K_PREFIX + id);
      return j({ ok: true });
    }

    /* ---- 验证密钥 ---- */
    if (p === 'verify' && method === 'GET') {
      return a.ok ? j({ ok: true, role: a.role, label: a.label, perms: a.perms || [], perm: a.perm == null ? null : a.perm, scope: a.scope || null }) : j({ ok: false, error: '无效密钥' }, 401);
    }

    return j({ ok: false, error: 'API not found' }, 404);
  } catch (e) {
    return j({ ok: false, error: String(e && e.message || e) }, 500);
  }
}

/* ---------------- 页面 ---------------- */

const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CF Vault — 文件与数据库管理台</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%232563eb'/%3E%3Ctext x='32' y='44' font-size='32' text-anchor='middle' fill='%23fff'%3E%E2%97%88%3C/text%3E%3C/svg%3E">
<style>
  :root{
    --bg:#f3f6fb;--card:#ffffff;--card2:#f8fafc;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;
    --brand:#2563eb;--brand2:#0ea5e9;--danger:#dc2626;
    --shadow:0 6px 24px rgba(15,23,42,.06);--radius:14px;
  }
  html[data-theme="dark"]{
    --bg:#0b1220;--card:#111a2e;--card2:#162139;--ink:#e2e8f0;--muted:#94a3b8;--line:#22304d;
    --shadow:0 8px 28px rgba(0,0,0,.4);
  }
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink);transition:background .2s,color .2s;}
  body::before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(900px 380px at 50% -10%,rgba(37,99,235,.12),transparent);z-index:0;}
  .wrap{position:relative;z-index:1;max-width:1080px;margin:0 auto;padding:12px 16px 70px;}
  .topbar{position:sticky;top:0;z-index:20;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 2px;margin-bottom:10px;background:var(--bg);border-bottom:1px solid transparent;}
  .brand{display:flex;align-items:center;gap:8px;font-weight:800;font-size:17px;letter-spacing:.2px;}
  .logo{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px;}
  .ver{font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(37,99,235,.12);color:var(--brand);font-weight:700;}
  .right{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
  .chip{padding:3px 10px;border-radius:999px;background:rgba(37,99,235,.1);color:var(--brand);font-weight:700;font-size:12px;border:1px solid rgba(37,99,235,.2);}
  .card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:14px;box-shadow:var(--shadow);}
  .center{text-align:center;}
  .btn{border:0;border-radius:10px;padding:9px 14px;font-size:13.5px;font-weight:600;cursor:pointer;background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;transition:transform .12s,opacity .15s;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;}
  .btn:hover{opacity:.92}
  .btn:active{transform:scale(.97)}
  .btn.sm{padding:6px 10px;font-size:12.5px;border-radius:9px;}
  .btn.ghost{background:rgba(37,99,235,.08);color:var(--brand);border:1px solid rgba(37,99,235,.22);}
  .btn.danger{background:rgba(220,38,38,.1);color:var(--danger);border:1px solid rgba(220,38,38,.25);}
  .btn:disabled{opacity:.5;cursor:default;}
  .iconbtn{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;width:34px;height:34px;cursor:pointer;font-size:15px;}
  input[type=text],input[type=password],input[type=search],select{padding:9px 11px;border:1.5px solid var(--line);border-radius:10px;font-size:13.5px;outline:none;background:var(--card);color:var(--ink);}
  input:focus,select:focus,textarea:focus{border-color:var(--brand);box-shadow:0 0 0 3px rgba(37,99,235,.15);}
  a{color:var(--brand);}
  #login{max-width:430px;margin:7vh auto 0;padding:26px;}
  #login h2{margin:0 0 6px;font-size:20px;}
  .muted{color:var(--muted);font-size:12.5px;margin:0 0 14px;}
  #keyinput{width:100%;margin-bottom:10px;padding:11px 12px;}
  #login .btn{width:100%;}
  .err{color:var(--danger);font-size:12.5px;min-height:18px;margin-top:8px;}
  .hint{font-size:11.5px;color:var(--muted);margin-top:6px;}
  .sub{font-size:11.5px;color:var(--muted);margin-top:3px;}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;}
  .stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:11px 12px;box-shadow:var(--shadow);}
  .stat .k{font-size:11.5px;color:var(--muted);display:flex;justify-content:space-between;gap:6px;}
  .stat .v{font-size:19px;font-weight:800;margin-top:2px;}
  .stat .v.sm{font-size:13.5px;font-weight:700;}
  .stat .sub{font-size:11px;color:var(--muted);margin-top:3px;}
  .bar{height:5px;background:rgba(37,99,235,.12);border-radius:3px;overflow:hidden;margin-top:6px;}
  .bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--brand),var(--brand2));border-radius:3px;transition:width .35s;}
  .bar.warn i{background:linear-gradient(90deg,#f59e0b,#ef4444);}
  .tabs{display:flex;gap:6px;margin:14px 0 10px;background:var(--card);border:1px solid var(--line);padding:5px;border-radius:12px;width:max-content;box-shadow:var(--shadow);}
  .tab{border:0;background:transparent;color:var(--muted);border-radius:9px;padding:7px 16px;font-size:13px;font-weight:700;cursor:pointer;}
  .tab.on{background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;}
  #drop{margin-top:2px;border:2px dashed var(--line);border-radius:var(--radius);text-align:center;padding:22px 14px;background:var(--card);transition:.18s;box-shadow:var(--shadow);}
  #drop.over{border-color:var(--brand);background:rgba(37,99,235,.06);}
  .dropmsg{font-size:13.5px;}
  .up{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--muted);margin-top:8px;}
  .up .un{flex:0 1 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink);}
  .up .bar{flex:1;margin:0;}
  .up .upc{width:78px;text-align:right;flex:0 0 auto;}
  .up .x{border:0;background:transparent;color:var(--muted);cursor:pointer;font-size:13px;padding:2px 4px;}
  #uploads{margin-top:8px;text-align:left;}
  .toolbar{display:flex;gap:8px;margin:12px 0 8px;flex-wrap:wrap;align-items:center;}
  .searchwrap{flex:1;min-width:180px;display:flex;align-items:center;gap:6px;background:var(--card);border:1.5px solid var(--line);border-radius:10px;padding:0 10px;}
  .searchwrap input{border:0;box-shadow:none !important;flex:1;padding:9px 0;background:transparent;min-width:60px;}
  .searchwrap span{opacity:.5;font-size:13px;}
  .selbar{display:none;align-items:center;gap:10px;background:rgba(37,99,235,.08);border:1px solid rgba(37,99,235,.2);border-radius:10px;padding:7px 12px;font-size:12.5px;margin-bottom:8px;}
  .files{display:flex;flex-direction:column;gap:8px;}
  .files.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px;}
  .file{display:flex;align-items:center;gap:11px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:9px 11px;transition:border-color .15s,box-shadow .15s;}
  .file:hover{border-color:rgba(37,99,235,.35);box-shadow:var(--shadow);}
  .files.grid .file{flex-direction:column;align-items:stretch;}
  .files.grid .info{width:100%;}
  .files.grid .acts{justify-content:flex-start;margin-top:4px;}
  .files.grid .thumb{width:100%;height:118px;font-size:40px;}
  .thumb{width:46px;height:46px;border-radius:10px;background:var(--card2);display:flex;align-items:center;justify-content:center;overflow:hidden;font-size:22px;flex:0 0 auto;border:1px solid var(--line);cursor:pointer;}
  .thumb img,.thumb video{width:100%;height:100%;object-fit:cover;display:block;}
  .info{flex:1;min-width:0;}
  .fname{font-size:13.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .fmeta{font-size:11.5px;color:var(--muted);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .badge{display:inline-block;padding:1px 7px;border-radius:999px;background:rgba(37,99,235,.1);color:var(--brand);font-size:10.5px;font-weight:700;margin-left:4px;vertical-align:1px;}
  .acts{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end;}
  .acts button{font-size:11.5px;padding:4px 8px;border-radius:7px;border:1px solid var(--line);background:var(--card2);color:var(--ink);cursor:pointer;}
  .acts button:hover{background:rgba(37,99,235,.1);border-color:rgba(37,99,235,.3);}
  .acts button.del{color:var(--danger);}
  .empty{text-align:center;color:var(--muted);font-size:13px;padding:26px 10px;border:1px dashed var(--line);border-radius:12px;}
  .modal{position:fixed;inset:0;background:rgba(15,23,42,.5);display:none;align-items:center;justify-content:center;z-index:60;padding:14px;backdrop-filter:blur(3px);}
  .modalbox{background:var(--card);border-radius:16px;padding:18px;width:min(620px,96vw);max-height:88vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.3);animation:pop .15s ease;}
  .modalbox.wide{width:min(900px,96vw);}
  @keyframes pop{from{transform:scale(.96);opacity:0}to{transform:scale(1);opacity:1}}
  .modalbox h3{margin:0 0 12px;font-size:16px;}
  .keyrow{display:flex;justify-content:space-between;gap:8px;align-items:center;border:1px solid var(--line);border-radius:10px;padding:8px 10px;font-size:12.5px;margin-bottom:6px;background:var(--card2);}
  .newkey{background:rgba(22,163,74,.08);border:1px solid rgba(22,163,74,.3);border-radius:10px;padding:10px;margin:10px 0;font-size:12.5px;word-break:break-all;}
  .formrow{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center;}
  .chk{width:16px;height:16px;flex:0 0 auto;accent-color:var(--brand);cursor:pointer;}
  .modalbox textarea{width:100%;min-height:260px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;border:1.5px solid var(--line);border-radius:10px;padding:10px;resize:vertical;background:var(--card);color:var(--ink);}
  .field{margin-bottom:10px;}
  .field label{display:block;font-size:12px;color:var(--muted);margin-bottom:4px;}
  .kv{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px dashed var(--line);font-size:12.5px;}
  .kv b{color:var(--muted);font-weight:600;flex:0 0 auto;}
  pre.pvpre{background:var(--card2);border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;max-height:60vh;font-size:12.5px;white-space:pre-wrap;word-break:break-all;margin:0;}
  #pvbody img,#pvbody video{max-width:100%;border-radius:10px;display:block;margin:0 auto;}
  #pvbody audio{width:100%;}
  #pvbody iframe{width:100%;height:65vh;border:1px solid var(--line);border-radius:10px;}
  #toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(8px);background:#0f172a;color:#fff;padding:10px 16px;border-radius:10px;font-size:13px;opacity:0;pointer-events:none;transition:.22s;z-index:99;max-width:88vw;box-shadow:0 10px 30px rgba(0,0,0,.25);}
  #toast.show{opacity:1;transform:translateX(-50%) translateY(0);}
  #toast.err{background:#b91c1c;}
  #dragmask{position:fixed;inset:0;z-index:80;background:rgba(37,99,235,.12);border:3px dashed var(--brand);border-radius:16px;display:none;align-items:center;justify-content:center;font-size:18px;font-weight:800;color:var(--brand);pointer-events:none;}
  @media(max-width:620px){ .acts{justify-content:flex-start} .file{flex-wrap:wrap} .files.grid{grid-template-columns:repeat(auto-fill,minmax(150px,1fr))} }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div class="brand"><span class="logo">◈</span> CF Vault <span class="ver">v1.7</span></div>
    <div class="right" id="userbar" style="display:none">
      <span class="chip" id="keychip">已连接</span>
      <button class="iconbtn" id="themebtn" onclick="toggleTheme()" title="浅色 / 深色">🌙</button>
      <a class="btn ghost sm" href="/docs" target="_blank">API 文档</a>
      <button class="btn ghost sm" id="keysbtn" onclick="openKeys()">密钥管理</button>
      <button class="btn ghost sm" onclick="logout()">退出</button>
    </div>
  </div>

  <div class="card center" id="login">
    <h2>输入访问密钥</h2>
    <p class="muted">粘贴管理员给你的 API 密钥（cv_... 或 master 密钥）</p>
    <p class="muted" style="margin-top:-8px">外部程序 / 网站调用？<a href="/docs" target="_blank">查看 API 文档 →</a></p>
    <input type="password" id="keyinput" placeholder="密钥" autocomplete="off">
    <button class="btn" onclick="doLogin()">进入</button>
    <div class="err" id="loginerr"></div>
  </div>

  <div id="app" style="display:none">
    <div class="stats" id="statsgrid">
      <div class="stat"><div class="k">文件数</div><div class="v" id="st-count">–</div><div class="sub" id="st-base">外链 /f/&lt;id&gt; · 公开可下</div></div>
      <div class="stat"><div class="k">空间用量</div><div class="v" id="st-size">–</div><div class="bar"><i id="st-bar"></i></div><div class="sub" id="st-left"></div></div>
      <div class="stat"><div class="k">今日请求剩余</div><div class="v" id="st-req">–</div><div class="bar"><i id="st-reqbar"></i></div><div class="sub" id="st-reqsub"></div></div>
      <div class="stat"><div class="k">CPU 时间</div><div class="v sm" id="st-cpu">–</div><div class="sub" id="st-cpusub"></div></div>
      <div class="stat"><div class="k">单文件上限</div><div class="v" id="st-max">–</div><div class="sub" id="st-maxsub"></div></div>
      <div class="stat"><div class="k">KV 写入（今日）</div><div class="v" id="st-kv">–</div><div class="bar"><i id="st-kvbar"></i></div><div class="sub" id="st-kvsub"></div></div>
      <div class="stat"><div class="k">数据库（D1）</div><div class="v sm" id="st-db">–</div><div class="sub" id="st-dbsub"></div></div>
    </div>

    <div class="tabs">
      <button class="tab on" id="tab-files" onclick="showTab('files')">📁 文件</button>
      <button class="tab" id="tab-db" onclick="showTab('db')">🗄 数据库</button>
    </div>

    <div id="panel-files">
      <div class="card" id="drop">
        <input type="file" id="fileinput" multiple hidden>
        <div class="dropmsg"><b>拖拽文件到这里</b> 或 <a href="#" onclick="document.getElementById('fileinput').click();return false;">点击选择文件</a></div>
        <div class="hint" id="drophint">单个文件 ≤ 100MB（≤25MB 直传，更大的自动分块 20MB/块）· 上传后自动生成外链</div>
        <div id="uploads"></div>
      </div>
      <div class="hint" id="rohint" style="display:none">当前密钥只有只读权限：可浏览 / 下载 / 查看信息，不能上传或修改。</div>

      <div class="toolbar">
        <div class="searchwrap"><span>🔍</span><input type="search" id="search" placeholder="搜索文件名 / 类型 / ID（按 / 聚焦）" oninput="onSearch()"></div>
        <select id="sortby" onchange="renderFiles()" title="排序"><option value="t">时间新→旧</option><option value="t2">时间旧→新</option><option value="n">名称 A→Z</option><option value="s">大小大→小</option></select>
        <button class="btn ghost sm" id="viewbtn" onclick="toggleView()">▦ 网格</button>
        <button class="btn ghost sm" data-act="selall" id="selallbtn">全选</button>
        <button class="btn danger sm" data-act="batchdelfiles" id="batchdelbtn">删除所选</button>
        <button class="btn ghost sm" onclick="reload()">刷新</button>
      </div>
      <div class="selbar" id="selbar"><span>已选 <b id="selcount">0</b> 个文件</span><button class="btn ghost sm" onclick="clearSel()">取消选择</button></div>
      <div id="files" class="files"></div>
      <div id="more" class="center" style="display:none;margin-top:12px"><button class="btn ghost sm" onclick="loadMore()">加载更多</button></div>
    </div>

    <div id="panel-db" style="display:none">
      <div class="card" style="margin-top:2px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <b>数据库集合（D1）</b>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <input type="text" id="db-newcol" placeholder="新集合名" style="width:118px">
            <input type="text" id="db-newnote" placeholder="备注" style="width:96px">
            <button class="btn sm" onclick="createCol()">新建集合</button>
            <button class="btn ghost sm" onclick="loadDb(true)">刷新</button>
          </div>
        </div>
        <div id="db-meta" class="sub" style="margin-top:6px">—</div>
        <div id="db-cols" class="files" style="margin-top:8px"></div>
      </div>
      <div class="card" id="db-docs-card" style="margin-top:12px;display:none">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <b id="db-col-name">—</b>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn sm" onclick="newDoc()">新建文档</button>
            <button class="btn ghost sm" data-act="docsall" id="docsallbtn">全选</button>
            <button class="btn danger sm" onclick="batchDeleteDocs()" id="docsdelbtn">删除所选</button>
            <button class="btn ghost sm" onclick="closeCol()">关闭</button>
          </div>
        </div>
        <div class="toolbar" style="margin:10px 0 4px">
          <div class="searchwrap"><span>🔍</span><input type="search" id="docsearch" placeholder="过滤文档 id / 内容…" oninput="onDocSearch()"></div>
          <input type="text" id="dbq" placeholder="字段=值 精确查询" style="width:150px" onkeydown="if(event.key==='Enter')queryDocs()">
          <button class="btn ghost sm" onclick="queryDocs()">查询</button>
        </div>
        <div class="sub" id="db-docs-meta" style="margin-top:2px">—</div>
        <div id="db-docs" class="files" style="margin-top:8px"></div>
        <div id="more-docs" class="center" style="display:none;margin-top:10px"><button class="btn ghost sm" onclick="loadMoreDocs()">加载更多</button></div>
      </div>
    </div>
  </div>

  <div class="modal" id="keymodal">
    <div class="modalbox">
      <h3>API 密钥</h3>
      <div id="keylist"></div>
      <div class="formrow">
        <input type="text" id="newlabel" placeholder="备注，如：朋友手机">
        <select id="newscope" onchange="toggleScopeCol()"><option value="*">范围：全部（文件+数据库）</option><option value="files">范围：仅文件</option><option value="db">范围：数据库（全部集合）</option><option value="db/">范围：指定集合…</option></select>
        <input type="text" id="newcol" placeholder="集合名" style="display:none;width:92px">
        <select id="newperm" onchange="permHint()"><option value="4">4 · 只读</option><option value="6" selected>6 · 读写</option><option value="7">7 · 读写+管理（完全）</option><option value="5">5 · 读+管理</option><option value="3">3 · 写+管理</option><option value="2">2 · 只写</option><option value="1">1 · 仅管理</option><option value="0">0 · 禁用</option></select>
        <button class="btn sm" onclick="createKey()">创建密钥</button>
      </div>
      <div class="hint" id="permhint" style="margin-top:6px"></div>
      <div class="newkey" id="newkeybox" style="display:none"></div>
      <div style="margin-top:12px;text-align:right"><button class="btn ghost sm" onclick="closeKeys()">关闭</button></div>
    </div>
  </div>

  <div class="modal" id="infomodal">
    <div class="modalbox">
      <h3>文件信息</h3>
      <div id="infobody"></div>
      <div style="margin-top:12px;text-align:right"><button class="btn ghost sm" onclick="closeModal('infomodal')">关闭</button></div>
    </div>
  </div>

  <div class="modal" id="editmodal">
    <div class="modalbox">
      <h3 id="edit-title">编辑</h3>
      <div class="field" id="edit-idfield" style="display:none"><label>文档 ID（字母数字 . _ -）</label><input type="text" id="edit-id" placeholder="doc-id"></div>
      <div class="field"><label id="edit-hint">内容</label><textarea id="edit-text" spellcheck="false"></textarea></div>
      <div class="err" id="edit-err"></div>
      <div style="margin-top:10px;display:flex;gap:8px;justify-content:space-between;align-items:center">
        <button class="btn ghost sm" id="edit-fmt" onclick="formatEditJson()" style="display:none">格式化 JSON</button>
        <div style="display:flex;gap:8px"><button class="btn ghost sm" onclick="closeModal('editmodal')">取消</button><button class="btn sm" onclick="saveEdit()">保存 (Ctrl+S)</button></div>
      </div>
    </div>
  </div>

  <div class="modal" id="previewmodal">
    <div class="modalbox wide">
      <h3 id="pv-title">预览</h3>
      <div id="pvbody"></div>
      <div style="margin-top:12px;display:flex;gap:8px;justify-content:space-between;flex-wrap:wrap;align-items:center">
        <span class="hint" id="pv-meta"></span>
        <div style="display:flex;gap:8px"><a class="btn ghost sm" id="pv-open" target="_blank">新窗口打开</a><button class="btn ghost sm" onclick="closeModal('previewmodal')">关闭</button></div>
      </div>
    </div>
  </div>

  <div id="toast"></div>
  <div id="dragmask">松开鼠标上传文件</div>
</div>
<script>
var KEY = localStorage.getItem('cv_key') || '';
var FILES = [], CURSOR = '', ROLE = '', PERMS = [];
var loading = false, LOCAL = {}, TOMB = {}, SEL = {};
var CANW = true, CANR = true;
var DOCS = [], DOCSEL = {}, CURCOL = '', DBCOLS = [], DBTS = 0, DOC_TOTAL = 0, DOCQ = null;
var EDIT = { kind: '', id: '', col: '' };

function $(id){ return document.getElementById(id); }
function fmtSize(n){ n = Number(n)||0; if(n < 1024) return n + ' B'; if(n < 1048576) return (n/1024).toFixed(1) + ' KB'; if(n < 1073741824) return (n/1048576).toFixed(2) + ' MB'; return (n/1073741824).toFixed(2) + ' GB'; }
function fmtDate(t){ if(!t) return ''; var d=new Date(t); function p(x){return String(x).padStart(2,'0');} return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes()); }
function fmtNum(n){ return Number(n || 0).toLocaleString('en-US'); }
function fmtDur(ms){ ms = Number(ms) || 0; if(ms < 1000) return ms + ' ms'; if(ms < 60000) return (ms / 1000).toFixed(2) + ' s'; return Math.floor(ms / 60000) + ' 分 ' + Math.round((ms % 60000) / 1000) + ' 秒'; }
function esc(s){ return String(s).replace(/[&<>"']/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
function toast(msg, kind){ var t=$('toast'); t.textContent=msg; t.className='show' + (kind === 'err' ? ' err' : ''); clearTimeout(window._tt); window._tt=setTimeout(function(){ t.className=''; },2200); }

function applyTheme(t){ document.documentElement.setAttribute('data-theme', t); var b=$('themebtn'); if(b) b.textContent = (t === 'dark' ? '☀️' : '🌙'); try{ localStorage.setItem('cv_theme', t); }catch(e){} }
function toggleTheme(){ applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'); }
(function(){ var t = localStorage.getItem('cv_theme'); if(!t) t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'; applyTheme(t); })();

function permHas(p){
  if(PERMS.indexOf('*') >= 0) return true;
  if(PERMS.indexOf(p) >= 0) return true;
  if(p === 'files:read'){ for(var i=0;i<PERMS.length;i++){ if(PERMS[i] === 'files:write') return true; } }
  if(p === 'db:read'){ for(var i=0;i<PERMS.length;i++){ if(/^db:[^:]+:(read|write)$/.test(PERMS[i])) return true; } }
  return false;
}

function hdrs(extra){ var h = extra || {}; if(KEY) h['X-API-Key'] = KEY; return h; }
function api(path, opts){
  opts = opts || {};
  opts.headers = hdrs(opts.headers || {});
  if(opts.body && typeof opts.body === 'string' && !opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
  return fetch('/api/' + path, opts).then(function(r){
    return r.json().then(function(j){ if(!r.ok){ var er = new Error(j.error || ('HTTP ' + r.status)); er.status = r.status; throw er; } return j; },
      function(){ var er = new Error('HTTP ' + r.status); er.status = r.status; throw er; });
  });
}

function doLogin(){
  var k = $('keyinput').value.trim();
  if(!k){ $('loginerr').textContent='请输入密钥'; return; }
  KEY = k;
  api('home?limit=100').then(function(r){
    localStorage.setItem('cv_key', k);
    $('loginerr').textContent='';
    applyHome(r);
    $('login').style.display='none';
    $('app').style.display='block';
    $('userbar').style.display='flex';
  }).catch(function(e){ KEY=''; $('loginerr').textContent = e.message || '密钥无效'; });
}

function logout(){ localStorage.removeItem('cv_key'); KEY=''; location.reload(); }

function applyHome(r){
  ROLE = r.role || '';
  PERMS = r.perms || (r.role === 'master' ? ['*'] : []);
  CANR = permHas('files:read');
  CANW = permHas('files:write');
  var chip = '';
  if(ROLE === 'master') chip = 'master 密钥';
  else if(r.perm != null) chip = 'perm ' + r.perm + ' · ' + scopeName(r.scope);
  else chip = (ROLE === 'read' ? '只读' : '读写') + ' 密钥';
  $('keychip').textContent = chip;
  $('keysbtn').style.display = (PERMS.indexOf('*') >= 0 || PERMS.indexOf('keys') >= 0) ? '' : 'none';
  $('drop').style.display = CANW ? '' : 'none';
  $('rohint').style.display = CANW ? 'none' : 'block';
  var dbok = permHas('db:read');
  $('tab-db').style.display = dbok ? '' : 'none';
  if(!dbok && $('panel-db').style.display !== 'none') showTab('files');
  if(r.stats) window.STATS = r.stats;
  renderStats();
  FILES = mergeFiles(r.files || []);
  CURSOR = r.cursor || '';
  renderFiles();
  applyView();
  $('more').style.display = r.done ? 'none' : 'block';
}
function showApp(){
  $('login').style.display='none';
  $('app').style.display='block';
  $('userbar').style.display='flex';
  reload();
}

function mergeFiles(server){
  var out = [];
  var seen = {};
  (server || []).forEach(function(f){ if(TOMB[f.id]) return; if(LOCAL[f.id]) delete LOCAL[f.id]; if(!seen[f.id]){ seen[f.id]=1; out.push(f); } });
  for (var k in LOCAL){ if(!seen[k] && !TOMB[k]) out.unshift(LOCAL[k]); }
  return out;
}
function reload(){
  if(loading) return;
  loading = true;
  api('home?limit=100').then(function(r){
    applyHome(r);
    loading = false;
  }).catch(function(e){
    loading = false;
    if(e.status === 401){ localStorage.removeItem('cv_key'); location.reload(); return; }
    toast(e.message, 'err');
  });
}
function addLocalFile(j){
  var f = { id: j.id, n: j.name || j.id, s: j.size || 0, c: j.type || '', t: Date.now(), p: j.parts || 0 };
  LOCAL[j.id] = f;
  if(!FILES.some(function(x){return x.id === j.id;})) FILES.unshift(f);
  renderFiles();
  if(window.STATS){ STATS.count++; STATS.bytes += (f.s || 0); STATS.left = Math.max(0, (STATS.quota || 0) - STATS.bytes); renderStats(); }
}
function renderStats(){
  var s = window.STATS; if(!s) return;
  var rq = s.requests || {}, cpu = s.cpu || {}, kv = s.kv || {};
  $('st-count').textContent = fmtNum(s.count);
  $('st-size').textContent = fmtSize(s.bytes);
  var pct = s.quota ? Math.min(100, (s.bytes / s.quota) * 100) : 0;
  $('st-bar').style.width = pct.toFixed(1) + '%';
  $('st-bar').parentNode.className = 'bar' + (pct > 85 ? ' warn' : '');
  $('st-left').textContent = '剩余 ' + fmtSize(s.left != null ? s.left : Math.max(0, (s.quota || 0) - (s.bytes || 0))) + ' / ' + fmtSize(s.quota);
  $('st-req').textContent = fmtNum(rq.left) + ' 剩余';
  $('st-reqsub').textContent = '已用 ' + fmtNum(rq.used) + ' / ' + fmtNum(rq.limit) + '（本站 ' + fmtNum(rq.today) + ' · 代理 ' + fmtNum(rq.proxyToday) + '）';
  var rp = rq.limit ? Math.min(100, (rq.used || 0) / rq.limit * 100) : 0;
  $('st-reqbar').style.width = rp.toFixed(1) + '%';
  $('st-reqbar').parentNode.className = 'bar' + (rp > 85 ? ' warn' : '');
  $('st-cpu').textContent = fmtDur(cpu.todayMs);
  $('st-cpusub').textContent = '今日累计耗时 · 单次上限 ' + (cpu.limitMs || 10) + 'ms · 平均 ' + (cpu.avgMs || 0) + 'ms';
  $('st-max').textContent = Math.round((s.maxFile || 0) / 1048576) + ' MB';
  $('st-maxsub').textContent = '≤' + Math.round((s.directMax || 0) / 1048576) + 'MB 直传 · 更大自动分块（' + Math.round((s.chunk || 0) / 1048576) + 'MB/块）';
  $('st-kv').textContent = fmtNum(kv.writesToday) + ' / ' + fmtNum(kv.writesLimit);
  $('st-kvsub').textContent = '今日 KV 写入估算' + (s.storage === 'r2' ? ' · 存储 R2' : ' · 存储 KV');
  var kp = kv.writesLimit ? Math.min(100, (kv.writesToday || 0) / kv.writesLimit * 100) : 0;
  $('st-kvbar').style.width = kp.toFixed(1) + '%';
  $('st-kvbar').parentNode.className = 'bar' + (kp > 85 ? ' warn' : '');
  var db = s.db || {};
  $('st-db').textContent = fmtNum(db.collections || 0) + ' 集合 · ' + fmtNum(db.docs || 0) + ' 文档';
  $('st-dbsub').textContent = 'D1 已用 ' + fmtSize(db.bytes || 0) + ' / 5 GB';
}

function loadMore(){
  if(loading) return;
  loading = true;
  api('list?limit=100&cursor=' + encodeURIComponent(CURSOR)).then(function(r){
    FILES = FILES.concat((r.files || []).filter(function(f){ return !TOMB[f.id] && !FILES.some(function(x){ return x.id === f.id; }); }));
    CURSOR = r.cursor || '';
    renderFiles();
    $('more').style.display = r.done ? 'none' : 'block';
    loading = false;
  }).catch(function(e){ loading=false; toast(e.message, 'err'); });
}

function iconFor(c, n){
  c = String(c||''); n = String(n||'').toLowerCase();
  if (c.indexOf('image/') === 0) return '🖼';
  if (c.indexOf('video/') === 0) return '🎬';
  if (c.indexOf('audio/') === 0) return '♪';
  if (/\\.(zip|rar|7z|gz|tar)$/.test(n)) return '🗜';
  if (/\\.(pdf)$/.test(n)) return '📕';
  if (/\\.(txt|md|log)$/.test(n)) return '📄';
  return '📦';
}
function typeLabel(c, n){
  c = String(c || ''); n = String(n || '').toLowerCase();
  if (c.indexOf('image/') === 0) return '图片';
  if (c.indexOf('video/') === 0) return '视频';
  if (c.indexOf('audio/') === 0) return '音频';
  if (c.indexOf('pdf') >= 0 || /\\.pdf$/.test(n)) return 'PDF';
  if (c.indexOf('text/') === 0 || /\\.(txt|md|log|csv|json|xml|ya?ml|js|css|html?)$/.test(n)) return '文本';
  if (/\\.(zip|rar|7z|gz|tar)$/.test(n)) return '压缩包';
  return '文件';
}
function isTextFile(f){
  var c = String(f.c || ''), n = String(f.n || '').toLowerCase();
  if (c.indexOf('text/') === 0 || c.indexOf('json') >= 0 || c.indexOf('xml') >= 0 || c.indexOf('javascript') >= 0) return true;
  return /\\.(txt|md|log|csv|json|xml|ya?ml|js|css|html?|ini|conf)$/.test(n);
}
function canPreview(f){
  var c = String(f.c||''), n = String(f.n||'').toLowerCase();
  if (c.indexOf('image/') === 0 || c.indexOf('video/') === 0 || c.indexOf('audio/') === 0 || c.indexOf('pdf') >= 0 || /\\.pdf$/.test(n)) return true;
  return isTextFile(f);
}

var VIEW = localStorage.getItem('cv_view') || 'list';
function applyView(){
  var el = $('files'); if(!el) return;
  el.className = 'files' + (VIEW === 'grid' ? ' grid' : '');
  var b = $('viewbtn'); if(b) b.textContent = VIEW === 'grid' ? '☰ 列表' : '▦ 网格';
}
function toggleView(){ VIEW = (VIEW === 'grid') ? 'list' : 'grid'; try{ localStorage.setItem('cv_view', VIEW); }catch(e){} applyView(); }
function onSearch(){ clearTimeout(window._st); window._st = setTimeout(renderFiles, 120); }

function renderFiles(){
  var q = ($('search').value || '').trim().toLowerCase();
  var list = FILES.filter(function(f){
    if(!q) return true;
    return (f.n||'').toLowerCase().indexOf(q) >= 0 || (f.id||'').toLowerCase().indexOf(q) >= 0 || (f.c||'').toLowerCase().indexOf(q) >= 0 || typeLabel(f.c, f.n).indexOf(q) >= 0;
  });
  var s = ($('sortby') && $('sortby').value) || 't';
  list.sort(function(a,b){
    if(s === 'n') return String(a.n||'').localeCompare(String(b.n||''), 'zh');
    if(s === 's') return (b.s||0) - (a.s||0);
    if(s === 't2') return (a.t||0) - (b.t||0);
    return (b.t||0) - (a.t||0);
  });
  if(!list.length){
    $('files').innerHTML = '<div class="empty">' + (FILES.length ? '没有匹配的文件，换个关键词试试' : '还没有文件，上传一个试试') + '</div>';
    updateSelBar(); return;
  }
  var h = '';
  list.forEach(function(f){
    var isImg = String(f.c||'').indexOf('image/') === 0;
    var th = isImg ? '<img src="/f/' + encodeURIComponent(f.id) + '" loading="lazy" decoding="async" alt="">' : iconFor(f.c, f.n);
    h += '<div class="file" data-id="' + esc(f.id) + '">'
       +   '<input type="checkbox" class="chk" data-act="sel" data-id="' + esc(f.id) + '"' + (SEL[f.id] ? ' checked' : '') + '>'
       +   '<div class="thumb" data-act="preview" data-id="' + esc(f.id) + '" title="点击预览">' + th + '</div>'
       +   '<div class="info"><div class="fname" title="' + esc(f.n || f.id) + '">' + esc(f.n || f.id) + '<span class="badge">' + esc(typeLabel(f.c, f.n)) + '</span></div>'
       +   '<div class="fmeta">' + fmtSize(f.s) + (f.p > 1 ? ' · ' + f.p + ' 块' : '') + ' · ' + esc(f.c || 'application/octet-stream') + ' · ' + fmtDate(f.t) + ' · ' + esc(f.id) + '</div></div>'
       +   '<div class="acts">'
       +     (canPreview(f) ? '<button data-act="preview" data-id="' + esc(f.id) + '">预览</button>' : '')
       +     '<button data-act="link" data-id="' + esc(f.id) + '">链接</button>'
       +     '<button data-act="md" data-id="' + esc(f.id) + '">MD</button>'
       +     '<button data-act="dl" data-id="' + esc(f.id) + '">下载</button>'
       +     (CANW ? '<button data-act="rename" data-id="' + esc(f.id) + '">改名</button>' : '')
       +     (CANW ? '<button data-act="copyfile" data-id="' + esc(f.id) + '">复制</button>' : '')
       +     (CANW && isTextFile(f) ? '<button data-act="editfile" data-id="' + esc(f.id) + '">编辑</button>' : '')
       +     '<button data-act="info" data-id="' + esc(f.id) + '">信息</button>'
       +     (CANW ? '<button class="del" data-act="del" data-id="' + esc(f.id) + '">删除</button>' : '')
       +   '</div></div>';
  });
  $('files').innerHTML = h;
  updateSelBar();
}
function selCount(){ var n = 0; for (var k in SEL) { if (SEL[k]) n++; } return n; }
function updateSelBar(){
  var n = selCount();
  var b = document.querySelector('[data-act="batchdelfiles"]');
  if (b) b.textContent = n ? ('删除所选(' + n + ')') : '删除所选';
  var sa = $('selallbtn');
  if (sa) sa.textContent = (FILES.length > 0 && n >= FILES.length) ? '取消全选' : '全选';
  var bar = $('selbar'); if(bar) bar.style.display = n ? 'flex' : 'none';
  if($('selcount')) $('selcount').textContent = n;
}
function clearSel(){ SEL = {}; renderFiles(); }
function toggleSelAll(){
  var all = FILES.length > 0 && selCount() >= FILES.length;
  SEL = {};
  if (!all) FILES.forEach(function(f){ SEL[f.id] = true; });
  renderFiles();
}
function batchDeleteFiles(){
  var ids = [];
  for (var k in SEL) { if (SEL[k]) ids.push(k); }
  if (!ids.length) { toast('先勾选要删除的文件'); return; }
  if (!confirm('确定删除所选的 ' + ids.length + ' 个文件？删除后不可恢复！')) return;
  api('delete', { method: 'POST', body: JSON.stringify({ ids: ids }) }).then(function(r){
    var removed = 0;
    ids.forEach(function(id){
      var f = FILES.find(function(x){ return x.id === id; });
      if (f) removed += (f.s || 0);
      TOMB[id] = 1; delete LOCAL[id]; delete SEL[id];
    });
    FILES = FILES.filter(function(x){ return ids.indexOf(x.id) < 0; });
    if (window.STATS) {
      STATS.count = Math.max(0, (STATS.count || 0) - ids.length);
      STATS.bytes = Math.max(0, (STATS.bytes || 0) - removed);
      STATS.left = Math.max(0, (STATS.quota || 0) - STATS.bytes);
      renderStats();
    }
    renderFiles();
    toast('已删除 ' + (r.deleted || ids.length) + ' 个文件');
  }).catch(function(e){ toast(e.message, 'err'); });
}

function copyLink(id){ var u = location.origin + '/f/' + encodeURIComponent(id); copy(u); }
function copyMd(id){ var f = FILES.find(function(x){return x.id===id;}) || {}; var u = location.origin + '/f/' + encodeURIComponent(id); copy('![' + (f.n||id) + '](' + u + ')'); }
function dl(id){ window.open('/f/' + encodeURIComponent(id) + '?dl=1', '_blank'); }
function copy(s){ if(navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(s).then(function(){ toast('已复制: ' + s.slice(0,60)); }); } else { prompt('复制链接:', s); } }

function renameFile(id){
  var f = FILES.find(function(x){ return x.id === id; }) || {};
  var nn = prompt('新文件名：', f.n || '');
  if(nn === null || !nn.trim()) return;
  api('update', { method:'POST', body: JSON.stringify({ id: id, name: nn.trim() }) }).then(function(){ toast('已改名'); var f=FILES.find(function(x){return x.id===id;}); if(f) f.n=nn.trim(); if(LOCAL[id]) LOCAL[id].n=nn.trim(); renderFiles(); }).catch(function(e){ toast(e.message, 'err'); });
}
function copyFile(id){
  var f = FILES.find(function(x){ return x.id === id; }) || {};
  var nm = f.n || id;
  var dot = nm.lastIndexOf('.');
  var nn = prompt('复制为（新文件名）：', dot > 0 ? (nm.slice(0, dot) + ' 副本' + nm.slice(dot)) : (nm + ' 副本'));
  if(nn === null || !nn.trim()) return;
  api('copy', { method:'POST', body: JSON.stringify({ id: id, name: nn.trim() }) }).then(function(j){
    toast('已复制: ' + j.name);
    addLocalFile(j);
  }).catch(function(e){ toast(e.message, 'err'); });
}

function closeModal(id){ var m = $(id); if(m) m.style.display='none'; }
function openModal(id){ var m = $(id); if(m) m.style.display='flex'; }

function infoFile(id){
  api('info?id=' + encodeURIComponent(id)).then(function(j){
    var url = location.origin + '/f/' + encodeURIComponent(id);
    var rows = [
      ['文件名', j.n || id],
      ['ID', j.id || id],
      ['大小', fmtSize(j.s) + '（' + fmtNum(j.s) + ' 字节）'],
      ['类型', (j.c || '') + ' · ' + typeLabel(j.c, j.n)],
      ['更新时间', fmtDate(j.t)],
      ['分块', (j.p > 1) ? (j.p + ' 块 × ' + fmtSize(j.cs)) : '单块'],
      ['存储', j.storage === 'r2' ? 'R2' : 'KV'],
      ['外链', url],
      ['Markdown', '![' + (j.n || '') + '](' + url + ')']
    ];
    var h = '';
    rows.forEach(function(r){ h += '<div class="kv"><b>' + esc(r[0]) + '</b><span style="word-break:break-all;text-align:right">' + esc(r[1]) + '</span></div>'; });
    h += '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">'
       + '<button class="btn ghost sm" data-copy="' + esc(url) + '">复制外链</button>'
       + '<button class="btn ghost sm" data-copy="' + esc('![' + (j.n || '') + '](' + url + ')') + '">复制 Markdown</button></div>';
    $('infobody').innerHTML = h;
    openModal('infomodal');
  }).catch(function(e){ toast(e.message, 'err'); });
}

function editFile(id){
  var f = FILES.find(function(x){ return x.id === id; }) || {};
  fetch('/f/' + encodeURIComponent(id) + '?v=' + Date.now(), { cache: 'no-store' })
    .then(function(r){ if(!r.ok) throw new Error('读取失败 HTTP ' + r.status); return r.text(); })
    .then(function(txt){
      EDIT = { kind: 'file', id: id, col: '' };
      $('edit-title').textContent = '编辑文件：' + (f.n || id);
      $('edit-idfield').style.display = 'none';
      $('edit-fmt').style.display = 'none';
      $('edit-hint').textContent = '文件内容（UTF-8 文本，保存会覆盖原内容）';
      $('edit-text').value = txt;
      $('edit-err').textContent = '';
      openModal('editmodal');
    })
    .catch(function(e){ toast(e.message, 'err'); });
}

function previewFile(id){
  var f = FILES.find(function(x){ return x.id === id; }) || {};
  var url = '/f/' + encodeURIComponent(id);
  var c = String(f.c||''), n = String(f.n||id).toLowerCase();
  $('pv-title').textContent = f.n || id;
  $('pv-open').href = url;
  $('pv-meta').textContent = fmtSize(f.s) + ' · ' + (f.c || 'application/octet-stream') + ' · ' + fmtDate(f.t);
  var b = $('pvbody'); b.innerHTML = '<div class="hint">加载中…</div>';
  openModal('previewmodal');
  if(c.indexOf('image/') === 0){ b.innerHTML = '<img src="' + esc(url) + '" alt="">'; return; }
  if(c.indexOf('video/') === 0){ b.innerHTML = '<video controls src="' + esc(url) + '"></video>'; return; }
  if(c.indexOf('audio/') === 0){ b.innerHTML = '<audio controls src="' + esc(url) + '"></audio>'; return; }
  if(c.indexOf('pdf') >= 0 || /\\.pdf$/.test(n)){ b.innerHTML = '<iframe src="' + esc(url) + '"></iframe>'; return; }
  if(isTextFile(f)){
    fetch(url + '?v=' + Date.now(), { cache: 'no-store' }).then(function(r){ if(!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }).then(function(t){
      var cut = t.length > 200000 ? (t.slice(0, 200000) + '\\n…（已截断）') : t;
      b.innerHTML = '';
      var pre = document.createElement('pre'); pre.className = 'pvpre'; pre.textContent = cut; b.appendChild(pre);
    }).catch(function(e){ b.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; });
    return;
  }
  b.innerHTML = '<div class="hint">这个类型不支持在线预览，可以下载查看。</div>';
}

function delFile(id){
  var f0 = FILES.find(function(x){ return x.id === id; }) || {};
  if(!confirm('确定删除「' + (f0.n || id) + '」？删除后不可恢复！')) return;
  api('delete', { method:'POST', body: JSON.stringify({ ids: [id] }) }).then(function(){
    toast('已删除'); TOMB[id]=1; delete LOCAL[id]; delete SEL[id];
    FILES = FILES.filter(function(x){ return x.id !== id; });
    renderFiles();
    if(window.STATS){ STATS.count = Math.max(0, STATS.count-1); STATS.bytes = Math.max(0, STATS.bytes - (f0.s||0)); STATS.left = Math.max(0, (STATS.quota || 0) - STATS.bytes); renderStats(); }
  }).catch(function(e){ toast(e.message, 'err'); });
}

/* ---- 上传（直传 / 分块，带进度与取消） ---- */
function uploadRow(name, label){
  var row = document.createElement('div');
  row.className = 'up';
  row.innerHTML = '<span class="un"></span><span class="bar"><i></i></span><span class="upc"></span><button class="x" title="取消">✕</button>';
  row.querySelector('.un').textContent = name;
  row.querySelector('.upc').textContent = label;
  $('uploads').appendChild(row);
  return row;
}
function uploadOne(file){
  var maxf = (window.STATS && STATS.maxFile) || 104857600;
  var direct = (window.STATS && STATS.directMax) || 26214400;
  if(!CANW){ toast('当前密钥没有上传权限', 'err'); return; }
  if(file.size > maxf){ toast('超过 ' + Math.round(maxf/1048576) + 'MB 上限: ' + file.name, 'err'); return; }
  if(file.size > direct){ uploadChunked(file); return; }
  var row = uploadRow(file.name, '0%');
  var bar = row.querySelector('.bar i'), pct = row.querySelector('.upc');
  var xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload?name=' + encodeURIComponent(file.name));
  xhr.setRequestHeader('X-API-Key', KEY);
  xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
  xhr.upload.onprogress = function(e){ if(e.lengthComputable){ var p = Math.round(e.loaded / e.total * 100); bar.style.width = p + '%'; pct.textContent = p + '%'; } };
  xhr.onload = function(){
    try {
      var j = JSON.parse(xhr.responseText);
      if(xhr.status === 200 && j.ok){ bar.style.width='100%'; pct.textContent='完成'; toast('上传成功: ' + file.name); setTimeout(function(){ row.remove(); }, 1500); addLocalFile(j); }
      else { pct.textContent = '失败'; toast(j.error || ('上传失败 ' + xhr.status), 'err'); }
    } catch(e){ pct.textContent='失败'; toast('上传失败', 'err'); }
  };
  xhr.onerror = function(){ pct.textContent = '网络错误'; toast('上传失败: 网络错误', 'err'); };
  xhr.onabort = function(){ pct.textContent = '已取消'; setTimeout(function(){ row.remove(); }, 600); };
  row.querySelector('.x').onclick = function(){ try{ xhr.abort(); }catch(e){} };
  xhr.send(file);
}

function uploadChunked(file){
  var row = uploadRow(file.name, '准备中…');
  var bar = row.querySelector('.bar i'), pct = row.querySelector('.upc');
  var dead = false;
  row.querySelector('.x').onclick = function(){ dead = true; pct.textContent = '已取消'; setTimeout(function(){ row.remove(); }, 600); };
  api('upload/init', { method: 'POST', body: JSON.stringify({ name: file.name, size: file.size, type: file.type || '' }) }).then(function(info){
    var chunk = info.chunk || 20971520;
    var parts = info.parts || 1;
    var i = 0;
    function finish(){
      if(dead) return;
      pct.textContent = '合并中…';
      api('upload/finish', { method: 'POST', body: JSON.stringify({ id: info.id, name: file.name, size: file.size, type: file.type || '', parts: parts }) }).then(function(j){
        bar.style.width = '100%';
        pct.textContent = '完成';
        toast('上传成功: ' + file.name);
        setTimeout(function(){ row.remove(); }, 1500);
        addLocalFile(j);
      }).catch(function(e){ pct.textContent = '失败'; toast('合并失败: ' + e.message, 'err'); });
    }
    function next(){
      if(dead){ return; }
      if (i >= parts) { finish(); return; }
      var idx = i;
      var blob = file.slice(idx * chunk, Math.min(file.size, (idx + 1) * chunk));
      pct.textContent = '分块 ' + (idx + 1) + '/' + parts;
      bar.style.width = Math.round(idx / parts * 100) + '%';
      fetch('/api/upload/chunk?id=' + encodeURIComponent(info.id) + '&i=' + idx, { method: 'POST', headers: hdrs({ 'Content-Type': 'application/octet-stream' }), body: blob })
        .then(function(r){ return r.json().then(function(j){ if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); })
        .then(function(){ i++; next(); })
        .catch(function(e){ pct.textContent = '失败'; toast('分块 ' + (idx + 1) + ' 失败: ' + e.message, 'err'); });
    }
    next();
  }).catch(function(e){ pct.textContent = '失败'; toast(e.message, 'err'); });
}

$('fileinput').addEventListener('change', function(){
  var fs = $('fileinput').files;
  for (var i = 0; i < fs.length; i++) uploadOne(fs[i]);
  $('fileinput').value = '';
});

(function(){
  var mask = $('dragmask'), cnt = 0;
  window.addEventListener('dragenter', function(e){
    if(!CANW) return;
    if(e.dataTransfer && e.dataTransfer.types && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') < 0) return;
    e.preventDefault(); cnt++; mask.style.display = 'flex';
  });
  window.addEventListener('dragover', function(e){ if(CANW) e.preventDefault(); });
  window.addEventListener('dragleave', function(e){ if(!CANW) return; cnt = Math.max(0, cnt - 1); if(!cnt) mask.style.display = 'none'; });
  window.addEventListener('drop', function(e){
    if(!CANW) return;
    e.preventDefault(); cnt = 0; mask.style.display = 'none';
    var fs = e.dataTransfer && e.dataTransfer.files;
    if(fs && fs.length) for (var i = 0; i < fs.length; i++) uploadOne(fs[i]);
  });
  var d = $('drop');
  if(d){
    d.addEventListener('dragover', function(){ d.classList.add('over'); });
    d.addEventListener('dragleave', function(){ d.classList.remove('over'); });
    d.addEventListener('drop', function(){ d.classList.remove('over'); });
  }
})();

/* ---- 密钥管理 ---- */
function openKeys(){
  var m = $('keymodal'); if(m) m.style.display = 'flex';
  $('newkeybox').style.display = 'none';
  permHint();
  api('keys').then(function(r){
    var h = '';
    (r.keys || []).forEach(function(k){
      h += '<div class="keyrow"><div><b>' + esc(k.label || '(无备注)') + '</b> <span class="chip">' + esc(roleLabel(k)) + '</span><br><span style="color:#94a3b8;font-size:11px">' + fmtDate(k.created) + ' · ' + k.id.slice(0,12) + '…</span></div>'
         + '<button class="btn danger sm" data-act="keyrevoke" data-id="' + esc(k.id) + '">吊销</button></div>';
    });
    $('keylist').innerHTML = h || '<div class="hint">还没有子密钥，在下面创建一个。</div>';
  }).catch(function(e){ $('keylist').innerHTML = '<div class="hint">' + esc(e.message) + '</div>'; });
}
function closeKeys(){ closeModal('keymodal'); }
function permName(p){
  var n = Number(p);
  if(isNaN(n) || n < 0 || n > 7) return '';
  var out = [];
  if(n & 4) out.push('读');
  if(n & 2) out.push('写');
  if(n & 1) out.push('管理');
  return n + ' · ' + (out.length ? out.join('+') : '禁用');
}
function scopeName(s){
  if(!s || s === '*') return '全部';
  if(s === 'files') return '仅文件';
  if(s === 'db') return '数据库全部';
  if(s.indexOf('db/') === 0) return '集合 ' + s.slice(3);
  return s;
}
function roleLabel(k){
  if(k && k.perm != null) return permName(k.perm) + ' · 范围：' + scopeName(k.scope);
  var ps = (k && k.perms) || [];
  if(ps.indexOf('*') >= 0) return '全部权限';
  if(!ps.length) return k && k.role === 'read' ? '只读' : '读写';
  var map = { 'files:read': '文件读', 'files:write': '文件写', 'db:read': '数据库读', 'db:write': '数据库写', 'db:drop': '删集合', 'keys': '密钥管理', 'maint': '迁移/维护' };
  var out = [];
  ps.forEach(function(p){ out.push(map[p] || p); });
  return out.join(' · ');
}
function toggleScopeCol(){ $('newcol').style.display = $('newscope').value === 'db/' ? 'inline-block' : 'none'; }
function permHint(){
  if(!$('newperm')) return;
  var p = Number($('newperm').value), sc = $('newscope').value;
  var can = [];
  if(p & 4) can.push(sc === 'files' ? '看文件列表/文件信息' : sc === '*' ? '看文件 + 读数据库' : '读数据库');
  if(p & 2) can.push(sc === 'files' ? '上传/编辑/删除文件' : sc === '*' ? '上传/编辑/删除文件 + 写数据库' : '写文档/改删文档/建或改集合');
  if(p & 1) can.push(sc === '*' ? '删集合 + 管密钥 + 迁移维护' : sc === 'files' ? '（文件范围没有额外管理项）' : '删除集合');
  $('permhint').textContent = '数值 4=读 · 2=写 · 1=管理（可相加）；能做的事：' + (can.length ? can.join('；') : '无（禁用）');
}
function createKey(){
  var label = $('newlabel').value.trim();
  var scope = $('newscope').value;
  if(scope === 'db/'){
    var c = $('newcol').value.trim();
    if(!/^[A-Za-z0-9_-]{1,40}$/.test(c)){ toast('集合名只能 1-40 位字母数字 _ -', 'err'); return; }
    scope = 'db/' + c;
  }
  var body = { label: label, perm: Number($('newperm').value), scope: scope };
  if(body.perm === 0 && !confirm('perm=0 表示禁用这个密钥，确定创建？')) return;
  api('keys', { method:'POST', body: JSON.stringify(body) }).then(function(r){
    $('newlabel').value = '';
    openKeys();
    $('newkeybox').style.display='block';
    $('newkeybox').innerHTML = '<b>新密钥已创建（只显示一次，请立刻保存）：</b><br><code style="user-select:all">' + esc(r.key) + '</code> <button class="btn sm" data-copy="' + esc(r.key) + '">复制</button><br><span class="hint">权限：' + esc(roleLabel(r)) + '</span>';
  }).catch(function(e){ toast(e.message, 'err'); });
}
function revokeKey(id){
  if(!confirm('吊销这个密钥？')) return;
  api('keys?id=' + id, { method:'DELETE' }).then(function(){ toast('已吊销'); openKeys(); }).catch(function(e){ toast(e.message, 'err'); });
}

/* ---- 数据库（D1）管理台 ---- */
function showTab(t){
  $('panel-files').style.display = (t === 'files') ? '' : 'none';
  $('panel-db').style.display = (t === 'db') ? '' : 'none';
  $('tab-files').className = 'tab' + (t === 'files' ? ' on' : '');
  $('tab-db').className = 'tab' + (t === 'db' ? ' on' : '');
  if(t === 'db' && (Date.now() - DBTS > 15000 || !DBCOLS.length)) loadDb();
}
function loadDb(){
  DBTS = Date.now();
  api('db').then(function(r){
    DBCOLS = r.collections || [];
    var tot = r.total || {};
    $('db-meta').textContent = DBCOLS.length + ' 个集合 · ' + fmtNum(tot.docs) + ' 篇文档 · ' + fmtSize(tot.bytes) + ' · 后端 D1';
    var h = '';
    DBCOLS.forEach(function(c){
      h += '<div class="file">'
         + '<div class="info"><div class="fname">' + esc(c.name) + (c.note ? '<span class="badge">' + esc(c.note) + '</span>' : '') + '</div>'
         + '<div class="fmeta">' + fmtNum(c.docs) + ' 篇文档 · ' + fmtSize(c.bytes) + ' · ' + fmtDate(c.created) + '</div></div>'
         + '<div class="acts">'
         + '<button data-act="dbopen" data-name="' + esc(c.name) + '">打开</button>'
         + '<button data-act="dbrename" data-name="' + esc(c.name) + '">改名</button>'
         + '<button data-act="dbcopy" data-name="' + esc(c.name) + '">复制</button>'
         + '<button class="del" data-act="dbdrop" data-name="' + esc(c.name) + '">删除</button>'
         + '</div></div>';
    });
    $('db-cols').innerHTML = h || '<div class="empty">还没有集合，上面新建一个（API 写入文档时也会自动建）</div>';
  }).catch(function(e){ $('db-meta').textContent = e.message; });
}
function createCol(){
  var n = $('db-newcol').value.trim();
  if(!n){ toast('请输入集合名'); return; }
  api('db', { method: 'POST', body: JSON.stringify({ name: n, note: $('db-newnote').value.trim() }) }).then(function(r){
    $('db-newcol').value = ''; $('db-newnote').value = '';
    toast(r.created ? '已创建集合 ' + n : '集合已存在: ' + n);
    loadDb();
  }).catch(function(e){ toast(e.message, 'err'); });
}
function renameCol(name){
  var nn = prompt('把集合「' + name + '」改名为：', name);
  if(nn === null || !nn.trim() || nn.trim() === name) return;
  api('db/' + encodeURIComponent(name) + '/rename', { method: 'POST', body: JSON.stringify({ to: nn.trim() }) }).then(function(r){
    toast('已改名：' + name + ' → ' + r.name);
    if(CURCOL === name){ CURCOL = r.name; loadDocs(r.name); }
    loadDb();
  }).catch(function(e){ toast(e.message, 'err'); });
}
function copyCol(name){
  var nn = prompt('把集合「' + name + '」（含全部文档）复制为：', name + '_copy');
  if(nn === null || !nn.trim()) return;
  api('db/' + encodeURIComponent(name) + '/copy', { method: 'POST', body: JSON.stringify({ to: nn.trim() }) }).then(function(r){
    toast('已复制 ' + r.docs + ' 篇文档 → ' + r.name);
    loadDb();
  }).catch(function(e){ toast(e.message, 'err'); });
}
function dropCol(name){
  if(!confirm('确定删除集合「' + name + '」及其全部文档？删除后不可恢复！')) return;
  if(!confirm('再确认一次：真的要删除集合「' + name + '」？')) return;
  api('db/' + encodeURIComponent(name), { method: 'DELETE' }).then(function(){
    toast('已删除集合 ' + name);
    if(CURCOL === name){ CURCOL = ''; $('db-docs-card').style.display = 'none'; }
    loadDb();
  }).catch(function(e){ toast(e.message, 'err'); });
}
function openCol(name){ CURCOL = name; loadDocs(name); }
function closeCol(){ CURCOL = ''; $('db-docs-card').style.display = 'none'; }
function loadDocs(col, append){
  if(!append){ CURCOL = col; DOCQ = null; }
  $('db-docs-card').style.display = 'block';
  $('db-col-name').textContent = '集合：' + CURCOL;
  var off = append ? DOCS.length : 0;
  api('db/' + encodeURIComponent(CURCOL) + '?limit=200&offset=' + off).then(function(r){
    DOC_TOTAL = r.total || 0;
    if(append) DOCS = DOCS.concat(r.docs || []);
    else { DOCS = r.docs || []; DOCSEL = {}; if($('docsearch')) $('docsearch').value = ''; if($('dbq')) $('dbq').value = ''; }
    renderDocs();
  }).catch(function(e){ $('db-docs-meta').textContent = e.message; DOCS = []; DOCSEL = {}; $('db-docs').innerHTML = ''; });
}
function loadMoreDocs(){ if(DOCS.length < DOC_TOTAL) loadDocs(CURCOL, true); }
function docSelCount(){ var n = 0; for (var k in DOCSEL) { if (DOCSEL[k]) n++; } return n; }
function updateDocSelUI(){
  var n = docSelCount();
  var b = $('docsdelbtn'); if(b) b.textContent = n ? ('删除所选(' + n + ')') : '删除所选';
  var sa = $('docsallbtn'); if(sa) sa.textContent = (DOCS.length > 0 && DOCSEL && docSelCount() >= DOCS.length) ? '取消全选' : '全选';
}
function onDocSearch(){ clearTimeout(window._dst); window._dst = setTimeout(renderDocs, 100); }
function renderDocs(){
  var q = ($('docsearch') ? $('docsearch').value : '').trim().toLowerCase();
  var list = DOCS.filter(function(d){
    if(!q) return true;
    var pv = JSON.stringify(d.data) || '';
    return String(d.id).toLowerCase().indexOf(q) >= 0 || pv.toLowerCase().indexOf(q) >= 0;
  });
  $('db-docs-meta').textContent = '共 ' + fmtNum(DOC_TOTAL) + ' 篇，显示 ' + list.length + ' 篇' + (DOCQ ? ' · 条件查询：' + DOCQ : '') + (docSelCount() ? ' · 已选 ' + docSelCount() + ' 篇' : '');
  var h = '';
  list.forEach(function(d){
    var pv = JSON.stringify(d.data) || '';
    if(pv.length > 90) pv = pv.slice(0, 90) + '…';
    h += '<div class="file"><input type="checkbox" class="chk" data-act="docsel" data-id="' + esc(d.id) + '"' + (DOCSEL[d.id] ? ' checked' : '') + '>'
       + '<div class="info"><div class="fname">' + esc(d.id) + '</div><div class="fmeta">' + esc(pv) + ' · ' + fmtDate(d.updated) + '</div></div>'
       + '<div class="acts">'
       + '<button data-act="doccopy" data-id="' + esc(d.id) + '">复制 JSON</button>'
       + '<button data-act="docedit" data-id="' + esc(d.id) + '">编辑</button>'
       + '<button class="del" data-act="docdel" data-id="' + esc(d.id) + '">删除</button>'
       + '</div></div>';
  });
  $('db-docs').innerHTML = h || '<div class="empty">' + (DOCS.length ? '没有匹配的文档' : '这个集合还没有文档，点「新建文档」') + '</div>';
  $('more-docs').style.display = (DOCS.length < DOC_TOTAL) ? 'block' : 'none';
  updateDocSelUI();
}
function toggleDocsAll(){
  var all = DOCS.length > 0 && DOCS.every(function(d){ return DOCSEL[d.id]; });
  DOCSEL = {};
  if(!all) DOCS.forEach(function(d){ DOCSEL[d.id] = true; });
  renderDocs();
}
function queryDocs(){
  var s = ($('dbq') ? $('dbq').value : '').trim();
  if(!s){ DOCQ = null; loadDocs(CURCOL); return; }
  var i = s.indexOf('=');
  if(i <= 0){ toast('格式：字段=值，例如 score=98', 'err'); return; }
  var k = s.slice(0, i).trim(), v = s.slice(i + 1).trim();
  var val;
  try { val = JSON.parse(v); } catch(e) { val = v; }
  var where = {}; where[k] = val;
  api('db/' + encodeURIComponent(CURCOL) + '/query', { method: 'POST', body: JSON.stringify({ where: where, limit: 100 }) }).then(function(r){
    DOCS = r.docs || []; DOCQ = s; DOC_TOTAL = (r.count != null ? r.count : DOCS.length); DOCSEL = {};
    renderDocs(); toast('查询到 ' + DOCS.length + ' 篇');
  }).catch(function(e){ toast(e.message, 'err'); });
}
function newDoc(){
  if(!CURCOL){ toast('先打开一个集合'); return; }
  EDIT = { kind: 'doc', id: '', col: CURCOL };
  $('edit-title').textContent = '新建文档 → ' + CURCOL;
  $('edit-idfield').style.display = 'block';
  $('edit-id').readOnly = false;
  $('edit-id').value = '';
  $('edit-fmt').style.display = '';
  $('edit-hint').textContent = 'JSON 内容（对象或数组）';
  $('edit-text').value = '{\\n  \\n}';
  $('edit-err').textContent = '';
  openModal('editmodal');
}
function docEdit(id){
  var d = DOCS.find(function(x){ return x.id === id; }) || { data: null };
  EDIT = { kind: 'doc', id: id, col: CURCOL };
  $('edit-title').textContent = '编辑文档：' + id + ' → ' + CURCOL;
  $('edit-idfield').style.display = 'block';
  $('edit-id').readOnly = true;
  $('edit-id').value = id;
  $('edit-fmt').style.display = '';
  $('edit-hint').textContent = 'JSON 内容（对象或数组）';
  $('edit-text').value = JSON.stringify(d.data, null, 2);
  $('edit-err').textContent = '';
  openModal('editmodal');
}
function docDel(id){
  if(!confirm('删除文档「' + id + '」？删除后不可恢复！')) return;
  api('db/' + encodeURIComponent(CURCOL) + '/' + encodeURIComponent(id), { method: 'DELETE' }).then(function(){
    toast('已删除 ' + id);
    loadDocs(CURCOL);
  }).catch(function(e){ toast(e.message, 'err'); });
}
function batchDeleteDocs(){
  var ids = [];
  for (var k in DOCSEL) { if (DOCSEL[k]) ids.push(k); }
  if(!ids.length){ toast('先勾选要删除的文档'); return; }
  if(!confirm('确定删除所选的 ' + ids.length + ' 篇文档？删除后不可恢复！')) return;
  api('db/' + encodeURIComponent(CURCOL) + '/batch-delete', { method: 'POST', body: JSON.stringify({ ids: ids }) }).then(function(r){
    toast('已删除 ' + (r.deleted || ids.length) + ' 篇文档');
    loadDocs(CURCOL);
    loadDb();
  }).catch(function(e){ toast(e.message, 'err'); });
}
function formatEditJson(){
  try { var o = JSON.parse($('edit-text').value); $('edit-text').value = JSON.stringify(o, null, 2); $('edit-err').textContent = ''; }
  catch(err){ $('edit-err').textContent = 'JSON 格式错误：' + err.message; }
}
function saveEdit(){
  if(EDIT.kind === 'file'){
    api('update', { method: 'POST', body: JSON.stringify({ id: EDIT.id, content: $('edit-text').value }) }).then(function(j){
      closeModal('editmodal');
      toast('已保存文件 ' + (j.name || EDIT.id));
      var f = FILES.find(function(x){ return x.id === EDIT.id; });
      if(f && j.size != null){
        if(window.STATS){ STATS.bytes += (j.size - (f.s || 0)); STATS.left = Math.max(0, (STATS.quota || 0) - STATS.bytes); }
        f.s = j.size;
      }
      renderFiles(); renderStats();
    }).catch(function(e){ $('edit-err').textContent = e.message; });
    return;
  }
  if(EDIT.kind === 'doc'){
    var did = ($('edit-id').value || '').trim();
    if(!did){ $('edit-err').textContent = '请填写文档 ID（字母数字 . _ -）'; return; }
    var obj;
    try { obj = JSON.parse($('edit-text').value); } catch(err){ $('edit-err').textContent = 'JSON 格式错误：' + err.message; return; }
    api('db/' + encodeURIComponent(EDIT.col) + '/' + encodeURIComponent(did), { method: 'PUT', body: JSON.stringify(obj) }).then(function(){
      closeModal('editmodal');
      toast('已保存文档 ' + did);
      loadDocs(EDIT.col);
      loadDb();
    }).catch(function(e){ $('edit-err').textContent = e.message; });
  }
}

document.addEventListener('click', function(e){
  var t = e.target;
  if(!t || !t.getAttribute) return;
  var cp = t.getAttribute('data-copy');
  if(cp != null){ copy(cp); return; }
  var act = t.getAttribute('data-act');
  if(!act) return;
  var id = t.getAttribute('data-id') || '';
  if(act === 'link') return copyLink(id);
  if(act === 'md') return copyMd(id);
  if(act === 'dl') return dl(id);
  if(act === 'preview') return previewFile(id);
  if(act === 'rename') return renameFile(id);
  if(act === 'del') return delFile(id);
  if(act === 'copyfile') return copyFile(id);
  if(act === 'editfile') return editFile(id);
  if(act === 'info') return infoFile(id);
  if(act === 'batchdelfiles') return batchDeleteFiles();
  if(act === 'selall') return toggleSelAll();
  if(act === 'keyrevoke') return revokeKey(id);
  if(act === 'dbopen') return openCol(t.getAttribute('data-name'));
  if(act === 'dbrename') return renameCol(t.getAttribute('data-name'));
  if(act === 'dbcopy') return copyCol(t.getAttribute('data-name'));
  if(act === 'dbdrop') return dropCol(t.getAttribute('data-name'));
  if(act === 'docsall') return toggleDocsAll();
  if(act === 'doccopy'){ var dd = DOCS.find(function(x){ return x.id === id; }); if(dd) copy(JSON.stringify(dd.data, null, 2)); return; }
  if(act === 'docedit') return docEdit(id);
  if(act === 'docdel') return docDel(id);
});
document.addEventListener('change', function(e){
  var t = e.target;
  if(!t || !t.getAttribute) return;
  var act = t.getAttribute('data-act');
  if(act === 'sel'){ if(t.checked) SEL[t.getAttribute('data-id')] = true; else delete SEL[t.getAttribute('data-id')]; updateSelBar(); }
  if(act === 'docsel'){ var did = t.getAttribute('data-id'); if(t.checked) DOCSEL[did] = true; else delete DOCSEL[did]; updateDocSelUI(); var m=$('db-docs-meta'); if(m) m.textContent = m.textContent.indexOf('已选') >= 0 ? m.textContent.replace(/ · 已选 \\\\d+ 篇/, docSelCount() ? (' · 已选 ' + docSelCount() + ' 篇') : '') : (docSelCount() ? (m.textContent + ' · 已选 ' + docSelCount() + ' 篇') : m.textContent); }
});
document.addEventListener('click', function(e){
  if(e.target && e.target.classList && e.target.classList.contains('modal')) closeModal(e.target.id);
});
document.addEventListener('keydown', function(e){
  var tag = (e.target && e.target.tagName) || '';
  if(e.key === 'Escape'){
    var mods = ['previewmodal','editmodal','infomodal','keymodal'];
    for (var i = 0; i < mods.length; i++){ var m = $(mods[i]); if(m && m.style.display !== 'none' && m.style.display !== ''){ closeModal(mods[i]); return; } }
    return;
  }
  if(e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT'){
    if($('panel-files').style.display === 'none') return;
    e.preventDefault(); var s = $('search'); if(s) s.focus(); return;
  }
  if((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')){
    var em = $('editmodal');
    if(em && em.style.display === 'flex'){ e.preventDefault(); saveEdit(); }
  }
});
(function(){
  var ms = document.querySelectorAll('.modal');
  for (var i = 0; i < ms.length; i++){ ms[i].style.display = 'none'; }
})();

if(KEY){ showApp(); }
</script>
</body>
</html>
`;

/* ---------------- fetch 入口 ---------------- */

let PAGE_TAG = '';
function fnvHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export default {
  async fetch(request, env, ctx) {
    const t0 = Date.now();
    let res;
    try {
      res = await handleRequest(request, env, ctx);
    } catch (e) {
      res = j({ ok: false, error: String(e && e.message || e) }, 500);
    }
    try { trackRequest(env, ctx, Date.now() - t0); } catch { /* ignore */ }
    return res;
  },
};

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (p === '/docs' || p === '/api-docs') {
        return new Response(DOCS_HTML, { headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=300' } });
      }
      if (p === '/' || p === '/index.html') {
        if (!PAGE_TAG) PAGE_TAG = 'W/"page-' + PAGE.length + '-' + fnvHash(PAGE) + '"';
        if (request.headers.get('if-none-match') === PAGE_TAG) return new Response(null, { status: 304, headers: { 'ETag': PAGE_TAG, 'Cache-Control': 'no-cache' } });
        return new Response(PAGE, { headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-cache', 'ETag': PAGE_TAG } });
      }
      if (p.startsWith('/f/')) return await serveFile(request, env, url);
      if (p.startsWith('/api/')) return await api(request, env, url);

      if (p === '/favicon.ico') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2563eb"/><text x="32" y="42" font-size="30" text-anchor="middle" fill="#fff">◈</text></svg>', { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } });
      }
      return j({ ok: false, error: 'not found' }, 404);
    } catch (e) {
      return j({ ok: false, error: String(e && e.message || e) }, 500);
    }
}

/* ------------------------------------------------------------------ */
/* v1.3：数据分区 / D1 数据库服务 / 空间规划 / API 文档                */
/* ------------------------------------------------------------------ */

const SYS_RQ_PREFIX = 'sys:rq:';
const DB_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const DB_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

let dbSchemaReady = false;

async function ensureDb(env) {
  if (!env.DB) throw new Error('未绑定 D1 数据库（DB）');
  if (dbSchemaReady) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY, note TEXT DEFAULT '', created INTEGER)"),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, j TEXT NOT NULL, created INTEGER, updated INTEGER, PRIMARY KEY (col, id))'),
  ]);
  dbSchemaReady = true;
}

function rowDoc(row) {
  let data = null;
  try { data = JSON.parse(row.j); } catch { data = null; }
  return { id: row.id, data, created: Number(row.created) || 0, updated: Number(row.updated) || 0 };
}

async function dbStats(env) {
  if (!env.DB) return { backend: 'none', collections: 0, docs: 0, bytes: 0, items: [] };
  try {
    await ensureDb(env);
    const r = await env.DB.prepare('SELECT c.name AS name, c.note AS note, c.created AS created, COUNT(d.id) AS docs, COALESCE(SUM(LENGTH(d.j)), 0) AS bytes FROM collections c LEFT JOIN docs d ON d.col = c.name GROUP BY c.name ORDER BY c.name').all();
    const items = (r.results || []).map((x) => ({ name: x.name, note: x.note || '', created: Number(x.created) || 0, docs: Number(x.docs) || 0, bytes: Number(x.bytes) || 0 }));
    let docs = 0, bytes = 0;
    for (const it of items) { docs += it.docs; bytes += it.bytes; }
    return { backend: 'd1', collections: items.length, docs, bytes, items };
  } catch (e) {
    return { backend: 'd1', collections: 0, docs: 0, bytes: 0, items: [], error: String(e && e.message || e) };
  }
}

async function fileExists(env, id) {
  if (useR2(env)) {
    try { const o = await env.FILES.head(id); if (o) return true; } catch { /* ignore */ }
  }
  try {
    const r = await env.VAULT.getWithMetadata(F_PREFIX + id, { type: 'stream' });
    if (r && r.value != null) {
      try { r.value.cancel(); } catch { /* ignore */ }
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

async function dbQuery(request, env, col) {
  let b = {};
  try { b = await request.json(); } catch { /* ignore */ }
  const limit = Math.min(200, Number(b.limit) || 50);
  const offset = Math.max(0, Number(b.offset) || 0);
  const where = b.where && typeof b.where === 'object' ? b.where : null;
  let sql = 'SELECT id, j, created, updated FROM docs WHERE col = ?';
  const binds = [col];
  if (where) {
    for (const k of Object.keys(where).slice(0, 10)) {
      if (!/^[A-Za-z0-9_$.]{1,40}$/.test(k)) return j({ ok: false, error: 'where 字段名不合法: ' + k }, 400);
      sql += " AND json_extract(j, '$.\"" + k + "\"') = ?";
      const v = where[k];
      binds.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
  }
  sql += ' ORDER BY updated DESC LIMIT ? OFFSET ?';
  binds.push(limit, offset);
  const r = await env.DB.prepare(sql).bind(...binds).all();
  return j({ ok: true, collection: col, limit, offset, count: (r.results || []).length, docs: (r.results || []).map(rowDoc) });
}

async function dbApi(request, env, url, a, restPath) {
  if (!a.ok) return j({ ok: false, error: '密钥无效或缺失' }, 401);
  if (!env.DB) return j({ ok: false, error: '数据库服务未启用（未绑定 D1）' }, 503);
  await ensureDb(env);
  const method = request.method;
  const segs = String(restPath || '').split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });

  /* /api/db —— 集合列表 / 创建 */
  if (segs.length === 0) {
    if (method === 'GET') {
      const full = can(a, 'db:read');
      const scoped = dbScopedCols(a);
      if (!full && !scoped.length) return j({ ok: false, error: '该密钥没有 数据库·读 权限' }, 403);
      const d = await dbStats(env);
      const items = full ? d.items : d.items.filter((x) => scoped.indexOf(x.name) >= 0);
      let docs = 0, bytes = 0;
      for (const it of items) { docs += it.docs; bytes += it.bytes; }
      return j({ ok: true, backend: 'd1', collections: items, total: { docs, bytes } });
    }
    if (method === 'POST') {
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const name = String(b.name || '').trim();
      if (!DB_NAME_RE.test(name)) return j({ ok: false, error: '集合名只能 1-40 位字母数字 _ -' }, 400);
      if (!can(a, 'db:write', name)) return j({ ok: false, error: '该密钥没有集合 ' + name + ' 的 写 权限' }, 403);
      const old = await env.DB.prepare('SELECT name FROM collections WHERE name = ?').bind(name).first();
      if (!old) await env.DB.prepare('INSERT INTO collections (name, note, created) VALUES (?, ?, ?)').bind(name, String(b.note || '').slice(0, 200), Date.now()).run();
      return j({ ok: true, name, created: !old });
    }
    return j({ ok: false, error: 'METHOD' }, 405);
  }

  const col = segs[0];
  if (!DB_NAME_RE.test(col)) return j({ ok: false, error: '集合名只能 1-40 位字母数字 _ -' }, 400);

  /* /api/db/<col> —— 列表 / 批量查询 / 删除集合 */
  if (segs.length === 1) {
    if (method === 'GET') {
      if (!can(a, 'db:read', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 读 权限' }, 403);
      const limit = Math.min(200, Number(url.searchParams.get('limit')) || 50);
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const r = await env.DB.prepare('SELECT id, j, created, updated FROM docs WHERE col = ? ORDER BY updated DESC LIMIT ? OFFSET ?').bind(col, limit, offset).all();
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM docs WHERE col = ?').bind(col).first();
      return j({ ok: true, collection: col, total: Number(cnt && cnt.c) || 0, limit, offset, docs: (r.results || []).map(rowDoc) });
    }
    if (method === 'POST') return j({ ok: false, error: '请用 POST /api/db/<col>/query 做条件查询' }, 405);
    if (method === 'DELETE') {
      if (!can(a, 'db:drop', col)) return j({ ok: false, error: '该密钥没有 管理 权限（删除集合）' }, 403);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM docs WHERE col = ?').bind(col),
        env.DB.prepare('DELETE FROM collections WHERE name = ?').bind(col),
      ]);
      return j({ ok: true, dropped: col });
    }
    return j({ ok: false, error: 'METHOD' }, 405);
  }

  /* /api/db/<col>/query */
  if (segs.length === 2 && segs[1] === 'query' && method === 'POST') {
    if (!can(a, 'db:read', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 读 权限' }, 403);
    return await dbQuery(request, env, col);
  }

  /* /api/db/<col>/rename —— 集合改名（文档一起搬） */
  if (segs.length === 2 && segs[1] === 'rename' && method === 'POST') {
    if (!can(a, 'db:write', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 写 权限' }, 403);
    let b = {};
    try { b = await request.json(); } catch { /* ignore */ }
    const to = String(b.to || '').trim();
    if (!DB_NAME_RE.test(to)) return j({ ok: false, error: '新集合名只能 1-40 位字母数字 _ -' }, 400);
    if (to === col) return j({ ok: true, name: to, renamed: false });
    if (!can(a, 'db:write', to)) return j({ ok: false, error: '没有新集合 ' + to + ' 的 写 权限' }, 403);
    const old = await env.DB.prepare('SELECT name FROM collections WHERE name = ?').bind(col).first();
    if (!old) return j({ ok: false, error: '集合不存在' }, 404);
    const dup = await env.DB.prepare('SELECT name FROM collections WHERE name = ?').bind(to).first();
    if (dup) return j({ ok: false, error: '目标集合已存在: ' + to }, 409);
    await env.DB.batch([
      env.DB.prepare('UPDATE collections SET name = ? WHERE name = ?').bind(to, col),
      env.DB.prepare('UPDATE docs SET col = ? WHERE col = ?').bind(to, col),
    ]);
    return j({ ok: true, from: col, name: to, renamed: true });
  }

  /* /api/db/<col>/copy —— 复制集合（含全部文档） */
  if (segs.length === 2 && segs[1] === 'copy' && method === 'POST') {
    if (!can(a, 'db:write', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 写 权限' }, 403);
    let b = {};
    try { b = await request.json(); } catch { /* ignore */ }
    const to = String(b.to || (col + '_copy')).trim();
    if (!DB_NAME_RE.test(to)) return j({ ok: false, error: '新集合名只能 1-40 位字母数字 _ -' }, 400);
    if (to === col) return j({ ok: false, error: '不能复制到自身' }, 400);
    if (!can(a, 'db:write', to)) return j({ ok: false, error: '没有新集合 ' + to + ' 的 写 权限' }, 403);
    const old = await env.DB.prepare('SELECT name, note FROM collections WHERE name = ?').bind(col).first();
    if (!old) return j({ ok: false, error: '集合不存在' }, 404);
    const dup = await env.DB.prepare('SELECT name FROM collections WHERE name = ?').bind(to).first();
    if (dup) return j({ ok: false, error: '目标集合已存在: ' + to }, 409);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO collections (name, note, created) VALUES (?, ?, ?)').bind(to, (old.note ? old.note + ' (副本)' : ''), now),
      env.DB.prepare('INSERT INTO docs (col, id, j, created, updated) SELECT ?, id, j, created, updated FROM docs WHERE col = ?').bind(to, col),
    ]);
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM docs WHERE col = ?').bind(to).first();
    return j({ ok: true, from: col, name: to, docs: Number(cnt && cnt.c) || 0 });
  }

  /* /api/db/<col>/batch-delete —— 批量删文档 */
  if (segs.length === 2 && segs[1] === 'batch-delete' && method === 'POST') {
    if (!can(a, 'db:write', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 写 权限' }, 403);
    let b = {};
    try { b = await request.json(); } catch { /* ignore */ }
    const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200).map((x) => String(x)) : [];
    if (!ids.length) return j({ ok: false, error: 'missing ids' }, 400);
    for (let i = 0; i < ids.length; i += 50) {
      const grp = ids.slice(i, i + 50).map((x) => env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind(col, x));
      await env.DB.batch(grp);
    }
    return j({ ok: true, collection: col, deleted: ids.length });
  }

  /* /api/db/<col>/<id> —— 读 / 写（upsert）/ 删 */
  const id = segs[1];
  if (!DB_ID_RE.test(id)) return j({ ok: false, error: '文档 id 只能 1-80 位字母数字 . _ -' }, 400);
  if (method === 'GET') {
    if (!can(a, 'db:read', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 读 权限' }, 403);
    const row = await env.DB.prepare('SELECT id, j, created, updated FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
    if (!row) return j({ ok: false, error: '文档不存在' }, 404);
    return j(Object.assign({ ok: true, collection: col }, rowDoc(row)));
  }
  if (method === 'PUT' || method === 'POST') {
    if (!can(a, 'db:write', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 写 权限' }, 403);
    let data;
    try { data = await request.json(); } catch { return j({ ok: false, error: 'body 需要合法 JSON' }, 400); }
    const js = JSON.stringify(data == null ? null : data);
    if (js.length > SPACE.docMax) return j({ ok: false, error: '单个文档最大 ' + Math.round(SPACE.docMax / 1024) + 'KB' }, 413);
    await env.DB.prepare('INSERT OR IGNORE INTO collections (name, note, created) VALUES (?, ?, ?)').bind(col, '', Date.now()).run();
    const now = Date.now();
    const old = await env.DB.prepare('SELECT created FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
    if (old) await env.DB.prepare('UPDATE docs SET j = ?, updated = ? WHERE col = ? AND id = ?').bind(js, now, col, id).run();
    else await env.DB.prepare('INSERT INTO docs (col, id, j, created, updated) VALUES (?, ?, ?, ?, ?)').bind(col, id, js, now, now).run();
    return j({ ok: true, collection: col, id, created: !old, updated: now, bytes: js.length });
  }
  if (method === 'DELETE') {
    if (!can(a, 'db:write', col)) return j({ ok: false, error: '该密钥没有集合 ' + col + ' 的 写 权限' }, 403);
    await env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind(col, id).run();
    return j({ ok: true, collection: col, deleted: id });
  }
  return j({ ok: false, error: 'METHOD' }, 405);
}

/* ---------------- API 文档页面（/docs） ---------------- */

const DOCS_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CF Vault · 对接文档</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%232563eb'/%3E%3Ctext x='32' y='44' font-size='32' text-anchor='middle' fill='%23fff'%3E%E2%97%88%3C/text%3E%3C/svg%3E">
<style>
  :root{--bg:#f1f5f9;--card:#fff;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--brand:#2563eb;}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink);line-height:1.65;}
  .wrap{max-width:960px;margin:0 auto;padding:18px 16px 70px;}
  .topbar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;}
  .brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:17px;}
  .logo{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#2563eb,#0ea5e9);color:#fff;display:flex;align-items:center;justify-content:center;font-size:14px;}
  .topbar a{color:var(--brand);text-decoration:none;font-size:13px;}
  h1{font-size:24px;margin:8px 0 6px;}
  h2{font-size:17px;margin:26px 0 10px;padding-top:8px;border-top:1px solid var(--line);}
  h3{font-size:14px;margin:16px 0 6px;color:#334155;}
  p,li{font-size:13.5px;}
  code{background:#eef2ff;color:#3730a3;padding:1px 5px;border-radius:5px;font-size:12.5px;word-break:break-all;}
  pre{background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:10px;overflow:auto;font-size:12.5px;line-height:1.6;}
  pre code{background:transparent;color:inherit;padding:0;}
  table{width:100%;border-collapse:collapse;background:var(--card);border-radius:12px;overflow:hidden;margin:10px 0;font-size:13px;}
  th,td{border-bottom:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top;}
  th{background:#f8fafc;font-weight:600;}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:10px 0;}
  .muted{color:var(--muted);font-size:12px;}
  a{color:var(--brand);}
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div class="brand"><span class="logo">◈</span> CF Vault · 对接文档</div>
    <div><a href="/">← 管理台</a></div>
  </div>

  <h1>CF Vault · 对接文档</h1>
  <p class="muted">Base URL：<code>https://cfvault.pages.dev</code> · 所有接口支持 CORS（响应头 <code>Access-Control-Allow-Origin: *</code>，OPTIONS 预检返回 204）</p>

  <div class="card">
    <b>先看这里：能用管理台就不用写 API</b><br>
    管理台 <a href="/">/</a> 可以直接：上传 / 分块上传、批量删除、改名、复制文件、在线编辑文本、查看文件信息；「🗄 数据库」标签页里管理集合（新建 / 改名 / 复制 / 删除）和文档（新建 / 在线编辑 JSON / 批量删除）。
  </div>

  <h2>1. 三步对接</h2>
  <table>
    <tr><th>步骤</th><th>做法</th></tr>
    <tr><td>① 拿密钥</td><td>管理台右上「密钥管理」→ 选 <b>所属范围</b> + <b>数值权限</b> 创建（见第 2 节）。</td></tr>
    <tr><td>② 带密钥</td><td>每个请求加请求头 <code>X-API-Key: &lt;key&gt;</code>（或 <code>Authorization: Bearer &lt;key&gt;</code>）。</td></tr>
    <tr><td>③ 调接口</td><td>GET / POST / PUT / DELETE + JSON；上传是二进制 body。公开外链 <code>/f/&lt;id&gt;</code> 不需要密钥。</td></tr>
  </table>
  <pre><code>curl -H "X-API-Key: YOUR_KEY" "https://cfvault.pages.dev/api/list"</code></pre>

  <h2>2. 权限：一个数字 + 一个范围</h2>
  <table>
    <tr><th>数值位</th><th>含义</th><th>能做什么</th></tr>
    <tr><td><b>4</b></td><td>读</td><td>看文件列表 / 文件信息；读数据库集合与文档、条件查询</td></tr>
    <tr><td><b>2</b></td><td>写</td><td>上传 / 编辑 / 复制 / 改名 / 删除文件；建集合 / 写删文档 / 批量删 / 集合改名 / 复制集合</td></tr>
    <tr><td><b>1</b></td><td>管理</td><td>删除集合；范围是「全部 *」时还能管密钥 + 迁移维护</td></tr>
  </table>
  <p class="muted">数值可相加（写自动包含读）。常用：<b>4</b> 只读 · <b>6</b> 读写 · <b>7</b> 读写+管理（完全） · <b>0</b> 禁用。</p>
  <table>
    <tr><th>所属范围 scope</th><th>含义</th></tr>
    <tr><td><code>*</code></td><td>全部（文件 + 数据库）</td></tr>
    <tr><td><code>files</code></td><td>只管文件</td></tr>
    <tr><td><code>db</code></td><td>数据库的全部集合</td></tr>
    <tr><td><code>db/&lt;集合名&gt;</code></td><td>只属于某一个集合</td></tr>
  </table>
  <pre><code>// 创建密钥（管理台里也是同样选项）
POST /api/keys
{ "label": "只读朋友", "perm": 4, "scope": "*" }
{ "label": "上传脚本", "perm": 6, "scope": "files" }
{ "label": "笔记只读", "perm": 4, "scope": "db/notes" }
{ "label": "全权",     "perm": 7, "scope": "*" }
// 返回：{ ok:true, key:"cv_...", perm:6, scope:"files", perms:[...] }

// 查当前密钥权限
GET /api/verify  →  { ok:true, label:"上传脚本", perm:6, scope:"files" }

// 旧写法仍兼容
{ "label": "x", "role": "read" }    // = perm 4, scope *
{ "label": "y", "role": "write" }   // = perm 6, scope *
{ "label": "z", "perms": ["files:write", "db:notes:read"] }</code></pre>

  <h2>3. 接口一览</h2>
  <p class="muted">权限列：4 读 / 2 写 / 1 管理（和密钥数值对应）；「公开」不需要密钥；「任意」任意有效密钥。</p>
  <table>
    <tr><th>方法</th><th>路径</th><th>权限</th><th>说明</th></tr>
    <tr><td colspan="4"><b>文件</b></td></tr>
    <tr><td>GET</td><td><code>/api/list?limit=&amp;cursor=</code></td><td>4</td><td>文件列表</td></tr>
    <tr><td>GET</td><td><code>/api/home?limit=100</code></td><td>4</td><td>聚合：统计 + 文件列表（管理台首屏只用它）</td></tr>
    <tr><td>GET</td><td><code>/api/info?id=</code></td><td>4</td><td>文件信息：名称 / 大小 / 类型 / 时间 / 分块 / 存储 / 外链</td></tr>
    <tr><td>GET</td><td><code>/f/&lt;id&gt;</code></td><td>公开</td><td>下载 / 预览，支持 Range（206），<code>?dl=1</code> 强制下载</td></tr>
    <tr><td>POST</td><td><code>/api/upload?name=文件名</code></td><td>2</td><td>body = 二进制，≤25MB 直传</td></tr>
    <tr><td>POST</td><td><code>/api/upload/init</code> · <code>/chunk?id=&amp;i=</code> · <code>/finish</code></td><td>2</td><td>&gt;25MB 分块上传（20MB/块，最多 100MB）</td></tr>
    <tr><td>POST</td><td><code>/api/update</code></td><td>2</td><td>JSON <code>{"id","name?","c?","content?"}</code>；带 content 在线覆盖文本内容</td></tr>
    <tr><td>POST</td><td><code>/api/copy</code></td><td>2</td><td>JSON <code>{"id","name?"}</code> 复制文件</td></tr>
    <tr><td>POST</td><td><code>/api/delete</code></td><td>2</td><td>JSON <code>{"ids":[...]}</code> 删除（分块连块一起删）</td></tr>
    <tr><td>GET</td><td><code>/api/stats</code></td><td>任意</td><td>用量 / 请求 / CPU / KV / 数据库 / 空间规划</td></tr>
    <tr><td colspan="4"><b>数据库（D1 · JSON 文档）</b></td></tr>
    <tr><td>GET</td><td><code>/api/db</code></td><td>4</td><td>集合列表（只显示有权限的集合）</td></tr>
    <tr><td>POST</td><td><code>/api/db</code></td><td>2</td><td>JSON <code>{"name","note?"}</code> 新建集合</td></tr>
    <tr><td>DELETE</td><td><code>/api/db/&lt;col&gt;</code></td><td>1</td><td>删除集合及全部文档</td></tr>
    <tr><td>POST</td><td><code>/api/db/&lt;col&gt;/rename</code> · <code>/copy</code></td><td>2</td><td>JSON <code>{"to":"新名字"}</code> 集合改名 / 复制（含全部文档）</td></tr>
    <tr><td>GET</td><td><code>/api/db/&lt;col&gt;?limit=&amp;offset=</code></td><td>4</td><td>文档列表（按更新时间倒序）</td></tr>
    <tr><td>GET</td><td><code>/api/db/&lt;col&gt;/&lt;id&gt;</code></td><td>4</td><td>读文档 → <code>{"id","data","created","updated"}</code></td></tr>
    <tr><td>PUT</td><td><code>/api/db/&lt;col&gt;/&lt;id&gt;</code></td><td>2</td><td>写 / 覆盖文档（任意 JSON，≤256KB；集合不存在自动建）</td></tr>
    <tr><td>DELETE</td><td><code>/api/db/&lt;col&gt;/&lt;id&gt;</code></td><td>2</td><td>删除文档</td></tr>
    <tr><td>POST</td><td><code>/api/db/&lt;col&gt;/batch-delete</code></td><td>2</td><td>JSON <code>{"ids":[...]}</code> 批量删（≤200）</td></tr>
    <tr><td>POST</td><td><code>/api/db/&lt;col&gt;/query</code></td><td>4</td><td>JSON <code>{"where":{"字段":值},"limit":50}</code> 等值查询（≤10 字段）</td></tr>
    <tr><td colspan="4"><b>管理</b></td></tr>
    <tr><td>GET / POST / DELETE</td><td><code>/api/keys</code>（DELETE 加 <code>?id=</code>）</td><td>1（范围 *）</td><td>子密钥：列表 / 创建 / 吊销</td></tr>
    <tr><td>POST</td><td><code>/api/migrate</code> · <code>/api/maintenance</code></td><td>1（范围 *）</td><td>KV→R2 迁移 / 数据维护</td></tr>
  </table>

  <h2>4. 对接示例</h2>
  <h3>网页 / 外站上传</h3>
  <pre><code>const BASE = 'https://cfvault.pages.dev', KEY = 'YOUR_KEY';
const r = await fetch(BASE + '/api/upload?name=' + encodeURIComponent(file.name), {
  method: 'POST',
  headers: { 'X-API-Key': KEY, 'Content-Type': file.type || 'application/octet-stream' },
  body: file,
});
const j = await r.json();   // { ok:true, id, url:"/f/&lt;id&gt;", name, size, type }
const link = BASE + j.url;</code></pre>
  <h3>分块上传（&gt;25MB）</h3>
  <pre><code>const init = await (await fetch(BASE + '/api/upload/init', { method:'POST', headers:{'X-API-Key':KEY,'Content-Type':'application/json'}, body: JSON.stringify({ name:file.name, size:file.size, type:file.type }) })).json();
for (let i = 0; i &lt; init.parts; i++) {
  const blob = file.slice(i * init.chunk, Math.min(file.size, (i + 1) * init.chunk));
  await fetch(BASE + '/api/upload/chunk?id=' + init.id + '&amp;i=' + i, { method:'POST', headers:{'X-API-Key':KEY,'Content-Type':'application/octet-stream'}, body: blob });
}
const fin = await (await fetch(BASE + '/api/upload/finish', { method:'POST', headers:{'X-API-Key':KEY,'Content-Type':'application/json'}, body: JSON.stringify({ id:init.id, name:file.name, size:file.size, type:file.type, parts:init.parts }) })).json();</code></pre>
  <h3>数据库：写、读、查</h3>
  <pre><code>// 写（不存在自动建集合）
await fetch(BASE + '/api/db/users/u_1001', { method:'PUT', headers:{'X-API-Key':KEY,'Content-Type':'application/json'}, body: JSON.stringify({ name:'小明', score:98 }) });
// 读
const one = await (await fetch(BASE + '/api/db/users/u_1001', { headers:{'X-API-Key':KEY} })).json();
// 条件查询
const q = await (await fetch(BASE + '/api/db/users/query', { method:'POST', headers:{'X-API-Key':KEY,'Content-Type':'application/json'}, body: JSON.stringify({ where:{ score:98 }, limit:20 }) })).json();</code></pre>
  <h3>curl 速查</h3>
  <pre><code>curl -H "X-API-Key: $KEY" https://cfvault.pages.dev/api/list
curl -X POST "https://cfvault.pages.dev/api/upload?name=cat.jpg" -H "X-API-Key: $KEY" -H "Content-Type: image/jpeg" --data-binary @cat.jpg
curl -X PUT https://cfvault.pages.dev/api/db/notes/n1 -H "X-API-Key: $KEY" -H "Content-Type: application/json" -d '{"title":"hi"}'
curl -H "X-API-Key: $KEY" "https://cfvault.pages.dev/api/db/notes/n1"</code></pre>

  <h2>5. 错误码</h2>
  <table>
    <tr><th>状态码</th><th>含义</th></tr>
    <tr><td>200 / 206</td><td>成功 / Range 部分内容</td></tr>
    <tr><td>400</td><td>参数不合法</td></tr>
    <tr><td>401</td><td>缺少或无效密钥</td></tr>
    <tr><td>403</td><td>权限不够（看返回的 error，会提示缺哪个权限）</td></tr>
    <tr><td>404 / 405</td><td>不存在 / 方法不支持</td></tr>
    <tr><td>413 / 416 / 507</td><td>太大 / Range 不合法 / 空间不足</td></tr>
    <tr><td>500 / 503</td><td>服务端错误 / 服务未启用</td></tr>
  </table>

  <h2>6. 数据放在哪（自动规划）</h2>
  <table>
    <tr><th>数据</th><th>位置</th><th>空间</th></tr>
    <tr><td>文件</td><td>KV <code>f:</code>（元数据/小文件）+ <code>p:</code>（分块）；开通 R2 后新文件自动进 R2（绑定 <code>FILES</code>），旧文件可 <code>/api/migrate</code></td><td>KV 1GB，预留 32MB 系统区，文件软上限 75%</td></tr>
    <tr><td>密钥</td><td>KV <code>k:</code></td><td>同上</td></tr>
    <tr><td>系统统计</td><td>KV <code>sys:</code>（<code>sys:stat</code>、<code>sys:rq:&lt;日期&gt;</code>，日志留 7 天）</td><td>同上</td></tr>
    <tr><td>数据库</td><td>D1 <code>cfvault-db</code>（表 collections / docs）</td><td>5GB</td></tr>
  </table>

  <p class="muted" style="margin-top:24px">CF Vault · 管理台 <a href="/">/</a> · 集中管理台 <a href="https://cwpp-proxy.pages.dev/__wp/hub">cwpp-proxy.pages.dev/__wp/hub</a></p>
</div>
</body>
</html>`;
