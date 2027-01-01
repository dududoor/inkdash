// Cloudflare Worker 入口：cron 聚合 -> KV 快照 -> 设备只读 /screen.json。
// 设备端是 Android 4.4，只能拿到这一份 JSON，所以业务判断全部在这里做完。

import { normalize, mask, DEFAULT_CONFIG } from './config.js';
import { buildScreen, patchImageLocks } from './screen.js';
import { fetchText, parseFeed, fetchWeatherAny, probeCalendar, qweatherConfig } from './collect.js';
import { collectQuota, renderTpl, probeQuota } from './quota.js';
import { prefetchCalendar, listRealDays, getCalBytes, auditCalendar, calWarnOf, calMeta, calVers, putCalOverride, delCalDay, calDays, dkAdd, forceNextBatch } from './calcache.js';
import { fetchDouban } from './douban.js';
import { cnDateParts } from './solar.js';
import { fnv1a } from './seed.js';
import { collectBackup, collectStaticScreen } from './backup.js';
import { probeCloud } from './cloud.js';

const K_CONFIG = 'config';
const K_SNAPSHOT = 'snapshot';
const K_LOG = 'log';
const K_BASE = 'base';
// 设备自己每轮 poll 报回来的两件事，合成一条记录：局域网地址（配置页据此拼"去设备传图"的链接）
// 和本机熄屏图张数（屏脚那行"本机管理 N 张"）。图片本体只在设备盘上，后端不再存任何一份。
const K_DEVICE = 'device';  // {ip,port,n,at}
// 快照超过这个年龄就算"聚合没在跑"。cron 是 */10，留两轮余量 → 25 分钟。
const HEALTH_STALE_SEC = 25 * 60;
// 单向历人工覆盖那张卡的单张上限（源站真卡约 130KB，3MB 是留足余量的护栏）
const CAL_MAX_BYTES = 3 * 1024 * 1024;

const CARD_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
let cardCache = { dayKey: '', bytes: null };
// 失败也要有记性：同一天的取图失败按 30 分钟冷却，设备反复进锁屏不会变成对站点的连环轰炸
let cardFail = { dayKey: '', until: 0, err: '' };

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type, x-admin-token'
    }, headers || {})
  });
}

// KV 里的 JSON 可能是半截或手工改坏的（dev 写盘掉电也会）。解析失败要落回默认值，
// 不能让 /api/config 和整条出屏链路一起 500。
function parseJson(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

// 所有要 JSON 请求体的接口统一走这里：坏 JSON 返回 400，而不是冒成 500。
// 后台的保存/预览/测试按钮就不会再只看到一句 "500 Internal Server Error"。
async function readJsonBody(request) {
  try {
    const v = await request.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (e) {
    return null;
  }
}

function badJson() {
  return json({ error: '请求体不是合法 JSON 对象' }, 400);
}

function authorized(req, env) {
  const token = env.ADMIN_TOKEN;
  // 没配口令就默认锁死后台：KV 里会存 Provider 的 header，绝不能裸奔。
  // 只有显式 ADMIN_OPEN=1（内网自测）才允许无口令访问。
  if (!token) return env.ADMIN_OPEN === '1';
  const h = req.headers.get('x-admin-token') || '';
  const u = new URL(req.url);
  return h === token || u.searchParams.get('t') === token;
}

async function loadConfig(env) {
  const raw = await env.DB.get(K_CONFIG);
  return normalize(parseJson(raw, DEFAULT_CONFIG));
}


function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// 只认 jpeg/png 的魔数：上传走的是浏览器 FileReader，扩展名可以随便编，字节头不行
function imageKind(u8) {
  if (u8.length > 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'image/jpeg';
  if (u8.length > 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'image/png';
  return '';
}

function cardImageResponse(bytes, kind, cache) {
  return new Response(bytes, {
    headers: {
      'Content-Type': kind || 'image/jpeg',
      'Cache-Control': cache || 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

// 只读快照里的 dayKey（= 今天），用来判断 /card.jpg?d= 是不是问的今天
async function readDayKey(env) {
  try {
    const raw = await env.DB.get(K_SNAPSHOT);
    return raw ? String(JSON.parse(raw).dayKey || '') : '';
  } catch (e) {
    return '';
  }
}

async function snapshotHash(env) {
  try {
    const raw = await env.DB.get(K_SNAPSHOT);
    return raw ? String(JSON.parse(raw).contentHash || '') : '';
  } catch (e) {
    return '';
  }
}

function stampName(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

// 两个 YYYYMMDD 相差几天（b - a，可为负）。按 UTC 日历日做减法，不掺时区。
function dkDiffDays(a, b) {
  const dayNo = n => Date.UTC(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100) / 86400000;
  return Math.round(dayNo(b) - dayNo(a));
}

function attachmentJson(body, name, extra) {
  return new Response(JSON.stringify(body), {
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Robots-Tag': 'noindex'
    }, extra || {})
  });
}

// cron 触发时拿不到 request.url，所以把最近一次真实访问的 origin 落到 KV 里，
// 让屏上的后台二维码指向设备实际够得着的那个地址。
async function noteBase(env, origin) {
  if (!origin) return;
  try {
    if ((await env.DB.get(K_BASE)) !== origin) await env.DB.put(K_BASE, origin);
  } catch (e) { /* 记不上不影响出屏 */ }
}

// 设备每轮 poll 把本机情况拼在查询串上：d/dp = Wi-Fi 地址（配置页据此拼"去设备传图"的链接），
// ln = 本机熄屏图张数（屏脚那行"本机管理 N 张"）。图片本体只在设备盘上，后端只记这两件事。
// 只认私网地址：公网请求经过代理后看到的 IP 连不到设备，拿它当链接只会让人白点。
// 内容没变就不写 KV —— 设备每 5 分钟来一次，每次都写等于白烧配额。
async function noteDevice(env, url) {
  const q = url.searchParams;
  const ip = (q.get('d') || '').trim();
  const port = Number(q.get('dp')) || 0;
  const parts = ip.split('.').map(Number);
  const priv = parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    && port >= 1 && port <= 65535
    && (parts[0] === 10
      || (parts[0] === 192 && parts[1] === 168)
      || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
      || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127));
  const hasCount = q.has('ln');
  const n = hasCount ? Math.max(0, Math.min(999, Number(q.get('ln')) || 0)) : -1;
  if (!priv && !hasCount) return;
  let changed = false;
  try {
    const old = parseJson(await env.DB.get(K_DEVICE), null) || {};
    const next = {
      ip: priv ? ip : String(old.ip || ''),
      port: priv ? port : (Number(old.port) || 0),
      n: n >= 0 ? n : (Number.isFinite(Number(old.n)) ? Number(old.n) : -1),
      at: Math.floor(Date.now() / 1000)
    };
    if (String(old.ip || '') === next.ip && Number(old.port) === next.port && Number(old.n) === next.n) return;
    changed = Number(old.n) !== next.n;
    await env.DB.put(K_DEVICE, JSON.stringify(next));
  } catch (e) { /* 记不上不影响出屏 */ }
  if (changed) {
    // 传图/删图后屏脚的张数要当场变，不能等下一次 cron（设备端传完会立刻 poll 一轮）
    try { await refreshCalLocks(env); } catch (e) { /* 下一轮 cron 会重建 */ }
  }
}

// 设备地址只在响应时挂上去，快照本身不存：它每几分钟就可能变，写进快照会让 contentHash 抖。
function attachDevice(screen, device) {
  if (!device || !device.ip) return screen;
  return Object.assign({}, screen, { device: { ip: device.ip, port: Number(device.port) || 0, n: Number(device.n), at: Number(device.at) || 0 } });
}

// 快照是"读-改-写"三步，rebuild（cron/手动）和 refreshCalLocks（日历覆盖、设备报数）并发时，
// 后写的会把先读那份覆盖掉 —— 传图撞上一次聚合，图就被吞。用 promise 链把对
// K_SNAPSHOT 的整段读改写串行化；Worker 单线程模型下这条链就是互斥锁。
let snapChain = Promise.resolve();
let snapHold = null;  // {label, since} 当前持锁轮次；挂死时 /api/health 直接指认是谁
let snapWait = 0;     // 排在锁后面的轮次数：持续 >0 就说明锁被一个永不落地的 await 占住了
function withSnapshotLock(fn, label) {
  snapWait++;
  const start = () => {
    snapWait--;
    snapHold = { label: String(label || ''), since: Math.floor(Date.now() / 1000) };
    const done = () => { snapHold = null; };
    return fn().then(r => { done(); return r; }, e => { done(); throw e; });
  };
  const run = snapChain.then(start, start); // 上一环失败也要放行下一环，不能把链卡死
  snapChain = run.then(() => {}, () => {});
  return run;
}

// 预取入口：只有 cron 到批次（nextBatch）才真发请求，其它调用是近乎免费的门控。
// 顺带跑每日一遍的源站自检（meta.auditDay 门控：今天已有缓存时零请求，卡未上线期间每轮最多探一次，用来捕捉当天补图）。
async function warmCalCache(env, config) {
  if (config.lock.calOn === false) return null;
  const parts = cnDateParts(Date.now());
  const ctx = {
    today: parts.key,
    template: config.lock.calendarTmpl,
    ahead: config.lock.calAhead,
    everyDays: config.lock.calEveryDays
  };
  const r = await prefetchCalendar(env, ctx);
  // 自检不能把预取带崩：它只是多写一行告警，失败下次 cron 再试
  try { await auditCalendar(env, ctx); } catch (e) { /* 告警写不上不影响出图，下次 cron 再试 */ }
  return r;
}

async function rebuild(env, config, reason, base) {
  return withSnapshotLock(() => rebuildLocked(env, config, reason, base), 'rebuild:' + reason);
}

async function rebuildLocked(env, config, reason, base) {
  const t0 = Date.now();
  const prevRaw = await env.DB.get(K_SNAPSHOT);
  const prev = parseJson(prevRaw, null);
  // 屏脚"本机管理 N 张"要读设备上报的本机张数：每次重建现读，不缓存
  config._device = parseJson(await env.DB.get(K_DEVICE), null);
  // 只读上一批次算好的清单（探测在 cron 的 prefetchCalendar 里按批次节流做了），这里不敲上游
  config._calDays = await listRealDays(env);
  // 源站自检结论同样是"读现成的"，rebuild 里不发请求；calOn=false 时也要能读到旧告警
  config._calWarn = await calWarnOf(env, cnDateParts(Date.now()).key);
  // 按天内容指纹（同一份 meta，读一次）：设备据此决定要不要重下某天那张
  config._calVers = await calVers(env);
  if (prev) {
    // 上一份快照里的额度值传给 Provider，抓失败时能显示旧数而不是 0
    const fb = Array.isArray(prev.bands) ? prev.bands.find(b => b && b.type === 'flapboard') : null;
    if (fb && Array.isArray(fb.rows)) {
      config._last = {};
      fb.rows.forEach(r => { if (r && r.id) config._last[r.id] = r; });
    }
  }
  // 和风凭证只从环境变量读，不进 KV、不进 /api/config
  const screen = await buildScreen(config, Date.now(), prev, base || (await env.DB.get(K_BASE)) || '', qweatherConfig(env));
  const ms = Date.now() - t0;
  await env.DB.put(K_SNAPSHOT, JSON.stringify(screen));
  await pushLog(env, { ts: Math.floor(Date.now() / 1000), reason: reason || 'cron', ms, hash: screen.contentHash, rss: screen.refresh.sourcesOk });
  return screen;
}

// 单向历按天覆盖/撤销后调这个：只打补丁、不抓外网，秒级把新的 lock.cal 塞进快照。
// 返回新 contentHash（没快照时返回空串，等第一次 cron）。
async function refreshCalLocks(env) {
  return withSnapshotLock(() => refreshCalLocksLocked(env), 'cal-locks');
}

async function refreshCalLocksLocked(env) {
  const raw = await env.DB.get(K_SNAPSHOT);
  if (!raw) return '';
  const screen = parseJson(raw, null);
  if (!screen || typeof screen !== 'object') return '';
  patchImageLocks(screen, parseJson(await env.DB.get(K_DEVICE), null),
    { days: await listRealDays(env), warn: await calWarnOf(env, cnDateParts(Date.now()).key), vers: await calVers(env) });
  await env.DB.put(K_SNAPSHOT, JSON.stringify(screen));
  return screen.contentHash;
}

async function pushLog(env, entry) {
  try {
    const raw = await env.DB.get(K_LOG);
    const parsed = parseJson(raw, []);
    const list = Array.isArray(parsed) ? parsed : [];
    list.unshift(entry);
    await env.DB.put(K_LOG, JSON.stringify(list.slice(0, 60)));
  } catch (e) { /* 日志不影响主流程 */ }
}

async function calendarBytes(env) {
  const raw = await env.DB.get(K_SNAPSHOT);
  if (!raw) return { err: '还没有快照，等第一次聚合' };
  let s;
  try {
    s = JSON.parse(raw);
  } catch (e) {
    return { err: '快照不可解析' };
  }
  const dk = String(s.dayKey || '');
  if (!/^\d{8}$/.test(dk)) return { err: 'dayKey 非法 ' + dk };
  // 顺序不能反：先读 KV 预取，再看进程内 memo。KV 是唯一能人工纠正的权威源
  // （源站会把前一天的图复制进今天的槽位，纠正只能改 KV 那一格），memo 挡在前面
  // 会让纠正后的字节被旧图遮住一整天。
  const pre = await getCalBytes(env, dk);
  if (pre) { cardCache = { dayKey: dk, bytes: pre.bytes }; return { bytes: pre.bytes }; }
  if (cardCache.dayKey === dk && cardCache.bytes) return { bytes: cardCache.bytes };
  const nowSec = Math.floor(Date.now() / 1000);
  if (cardFail.dayKey === dk && nowSec < cardFail.until) return { err: cardFail.err + '（30 分钟冷却中）' };
  const lock = s.lock || {};
  const origin = lock.origin || ('https://img.owspace.com/Public/uploads/Download/'
    + dk.slice(0, 4) + '/' + dk.slice(4, 8) + '.jpg');
  // 与 probeCalendar 同口径：CDN 证书坏时降级 http 再试，内容校验不放水
  const cands = [origin, origin.replace(/^https:/i, 'http:')];
  let lastErr = '';
  for (let i = 0; i < cands.length; i++) {
    if (i && cands[i] === cands[0]) break;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(cands[i], { headers: { 'User-Agent': CARD_UA }, signal: ctl.signal });
      if (!r.ok) { lastErr = '上游 ' + r.status; continue; }
      const buf = await r.arrayBuffer();
      // 单向历偶尔在图还没生成时回一个几百字节的占位，尺寸不够就当没有
      if (buf.byteLength < 8000) { lastErr = '上游内容过小 ' + buf.byteLength; continue; }
      // 与 probeCalendar 同口径的四重校验：光看状态码+大小不够，CDN 挂过的劫持页
      // 就是几百 KB 的合法 200 HTML，缓进 cardCache 会让设备全天黑屏
      const head = new Uint8Array(buf.slice(0, 4));
      const isJpeg = head[0] === 0xff && head[1] === 0xd8;
      const isPng = head[0] === 0x89 && head[1] === 0x50;
      if (!isJpeg && !isPng) { lastErr = '上游不是图片(f=' + head[0].toString(16) + ' p=' + head[1].toString(16) + ')'; continue; }
      cardCache = { dayKey: dk, bytes: buf };
      cardFail = { dayKey: '', until: 0, err: '' };
      return { bytes: buf };
    } catch (e) {
      lastErr = String((e && e.message) || e);
    } finally {
      clearTimeout(t);
    }
  }
  cardFail = { dayKey: dk, until: nowSec + 1800, err: lastErr };
  return { err: lastErr || '上游不可达' };
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-admin-token', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' } });

  // 存活探针：故意不碰快照锁，锁被占死时它必须照常回答，否则看门狗就成了瞎子。
  // 公开可访问（里面只有"快照多旧、谁持锁"，日期本身在 /screen.json 里就是公开的）。
  if (path === '/api/health') {
    const nowSec = Math.floor(Date.now() / 1000);
    const s = parseJson(await env.DB.get(K_SNAPSHOT), null);
    const gen = Number(s && s.generatedAt) || 0;
    return json({
      ok: gen > 0 && nowSec - gen <= HEALTH_STALE_SEC,
      ageSec: gen > 0 ? nowSec - gen : -1,        // -1 = 从来没有过快照
      dayKey: (s && s.dayKey) || '',
      staleLimitSec: HEALTH_STALE_SEC,
      hold: snapHold ? { label: snapHold.label, sec: nowSec - snapHold.since } : null,
      queued: snapWait,
      // 只报"有没有口令"，不报值：401 时靠这个判断是环境变量没进来，还是值不对
      auth: env.ADMIN_TOKEN ? 'token' : (env.ADMIN_OPEN === '1' ? 'open' : 'locked'),
      now: nowSec
    }, 200, { 'Cache-Control': 'no-store' });
  }

  if (path === '/screen.json' || path === '/api/screen') {
    ctx.waitUntil(noteBase(env, url.origin));
    ctx.waitUntil(noteDevice(env, url));
    // 设备地址是"随请求现取"的，不写进快照：它每几分钟就可能变，写进快照会让 contentHash 抖
    const device = parseJson(await env.DB.get(K_DEVICE), null);
    let raw = await env.DB.get(K_SNAPSHOT);
    let screen = parseJson(raw, null);
    // 快照缺失或损坏都走一次重建：脏 KV 不该让设备端一直拿 500/坏 JSON。
    if (!screen || typeof screen !== 'object' || !Array.isArray(screen.bands)) {
      const config = await loadConfig(env);
      screen = await rebuild(env, config, raw ? 'corrupt' : 'cold', url.origin);
      // 和命中快照那条路径同一口径：pollSec 可到 3600，冷启动路径给这么长的 max-age
      // 会让中间代理把第一份快照扣住一小时，两条路径缓存时长差一个量级没有道理
      return json(attachDevice(screen, device), 200, { 'Cache-Control': 'public, max-age=' + Math.max(15, Math.min(60, screen.ttlSec || 60)) });
    }
    const ageSec = Math.floor(Date.now() / 1000) - (Number(screen.generatedAt) || 0);
    if (ageSec > (Number(screen.ttlSec) || 600) * 2) {
      ctx.waitUntil((async () => { try { await rebuild(env, await loadConfig(env), 'stale', url.origin); } catch (e) {} })());
    }
    return json(attachDevice(screen, device), 200, { 'Cache-Control': 'public, max-age=' + Math.max(15, Math.min(60, Number(screen.ttlSec) || 60)) });
  }

  // 单向历原图在公网，设备只保证够得着 worker，所以由这里代一次、按天缓一份。
  // 缓存放进程内而不是 KV：dev 的 KV 桩只存字符串，而一天最多也就取一次。
  if (path === '/card.jpg') {
    // ?d=YYYYMMDD：按天取预存真图（设备的离线下载就靠它把未来几天的图提前落盘）。
    // 指定了某天却没预存到真图时，绝不拿"今天"顶替 —— 那会让屏上显示错日期的日历。
    const want = (url.searchParams.get('d') || '').trim();
    if (/^\d{8}$/.test(want)) {
      const hit = await getCalBytes(env, want);
      if (hit) return cardImageResponse(hit.bytes, hit.kind, 'public, max-age=86400');
      if (want !== (await readDayKey(env))) {
        return new Response('这一天还没有预存真图', {
          status: 503, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
        });
      }
      // want == 今天：落回下面的实时取图路径
    }
    const out = await calendarBytes(env);
    if (out.err) {
      // 零点刚过图往往还没上传，回 503 让设备继续留在信息页，别切到一张黑图
      return new Response(out.err, {
        status: 503,
        headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
      });
    }
    return cardImageResponse(out.bytes, 'image/jpeg', 'public, max-age=3600');
  }

  if (path === '/health') return json({ ok: true, ua: request.headers.get('User-Agent') || '' });

  if (path === '/admin' || path === '/admin.html' || path === '/') {
    if (!authorized(request, env)) return new Response('需要 ?t=<ADMIN_TOKEN>', { status: 401 });
    if (!env.ASSETS) return new Response('ASSETS 未绑定：检查 wrangler.toml 里的 [assets]', { status: 500 });
    const page = await env.ASSETS.fetch(new Request('https://assets/admin.html'));
    const out = new Response(page.body, page);
    out.headers.set('Cache-Control', 'no-store'); // 配置页改版不能让用户拿到旧表单
    return out;
  }

  // 以下都要 token
  if (path.startsWith('/api/')) {
    if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);

    if (path === '/api/config' && request.method === 'GET') {
      return json(mask(await loadConfig(env)));
    }

    if (path === '/api/config' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return badJson();
      const merged = normalize(body);
      // header 里是打码占位符的，保留原值，别把 •••••• 存进去
      const prev = await loadConfig(env);
      merged.quota.forEach(q => {
        const old = prev.quota.find(x => x.id === q.id);
        if (old && old.headers) Object.keys(q.headers).forEach(k => {
          if (/^•+$/.test(String(q.headers[k]))) q.headers[k] = old.headers[k];
        });
      });
      await env.DB.put(K_CONFIG, JSON.stringify(merged));
      // 日历预取可能要发 7 个上游请求；挂在 waitUntil 里，保存按钮立刻返回，
      // 下一次 cron 再把新抓到的天数补进快照（设备本轮的 lock.cal 少几天不影响出图）。
      ctx.waitUntil(warmCalCache(env, merged).catch(() => {}));
      const screen = await rebuild(env, merged, 'config-save', url.origin);
      return json({ ok: true, hash: screen.contentHash });
    }

    // 一键导出：配置 + 快照 + 设备上报，原样打包成一份 JSON（图片都在设备本地，不在这里）。
    // 文件里可能含 Provider 的 token，Content-Disposition 只负责下载，不负责保密。
    if (path === '/api/export' && request.method === 'GET') {
      try {
        const data = await collectBackup(env);
        return attachmentJson(data, 'jdread-backup-' + stampName(new Date()) + '.json');
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, 500);
      }
    }

    // EdgeOne Pages 只读迁移验证包：净化后的单份 screen.json，可直接放进静态站根目录。
    if (path === '/api/export/edgeone.json' && request.method === 'GET') {
      try {
        const s = await collectStaticScreen(env);
        return attachmentJson(s, 'screen.json');
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, 409);
      }
    }

    if (path === '/api/backup/status' && request.method === 'GET') {
      if (!env.BACKUP) {
        return json({ available: false, hint: '每日备份写在本机磁盘，只有 dev-server 提供；Cloudflare 部署没有本地目录' });
      }
      return json(Object.assign({ available: true }, await env.BACKUP.status()));
    }

    if (path === '/api/backup/run' && request.method === 'POST') {
      if (!env.BACKUP) return json({ available: false, error: '每日备份只在本机 dev-server 可用' }, 501);
      try {
        const st = await env.BACKUP.run('manual');
        return json(Object.assign({ available: true, ok: true }, st));
      } catch (e) {
        return json({ available: true, ok: false, error: String((e && e.message) || e) }, 500);
      }
    }

    if (path === '/api/backup/download' && request.method === 'GET') {
      if (!env.BACKUP) return json({ error: '每日备份只在本机 dev-server 可用' }, 501);
      const name = String(url.searchParams.get('name') || '');
      if (!/^jdread-\d{8}\.json$/.test(name)) return json({ error: '文件名非法' }, 400);
      const body = await env.BACKUP.read(name);
      if (!body) return json({ error: '没有这份备份' }, 404);
      return new Response(body, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="' + name + '"',
          'Cache-Control': 'no-store'
        }
      });
    }

    // 从服务器位置探一次云端 /screen.json：校验 JSON 形状，并和本机快照 hash 对照。
    // 地址取请求体里的草稿，用户不必先保存再测。
    if (path === '/api/cloud/test' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'JSON 不合法' }, 400); }
      return json(await probeCloud(body.url, await snapshotHash(env)));
    }

    if (path === '/api/preview' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return badJson();
      const draft = normalize(body);
      draft.lock.probe = false; // 预览不去打单向历，要验图点"复验数据源"
      const screen = await buildScreen(draft, Date.now(), null, url.origin, qweatherConfig(env)); // 不落 KV，纯预览
      return json(screen);
    }

    if (path === '/api/refresh' && request.method === 'POST') {
      const cfg = await loadConfig(env);
      // 同保存：预取不再挡在响应前面，手动刷新 1 秒级返回
      ctx.waitUntil(warmCalCache(env, cfg).catch(() => {}));
      const screen = await rebuild(env, cfg, 'manual', url.origin);
      return json({ ok: true, hash: screen.contentHash, generatedAt: screen.generatedAt });
    }

    if (path === '/api/log') {
      const raw = await env.DB.get(K_LOG);
      const list = parseJson(raw, []);
      return json(Array.isArray(list) ? list : []);
    }

    // 单向历按天：源站会自己把文件放错格子（2026-10-29 实测：`1029.jpg` 是 `1028.jpg` 的
    // 逐字节副本、真 29 号卡在 `1030.jpg` 里、30 号那张根本没上线）。我们不猜、不挪槽，
    // 这里只给一张"哪天有图 / 是占位 / 被人工覆盖过"的清单，外加覆盖与清除两个动作。
    if (path === '/api/cal' && request.method === 'GET') {
      const config = await loadConfig(env);
      const parts = cnDateParts(Date.now());
      const ahead = Math.max(1, Math.min(31, Number(config.lock.calAhead) || 7));
      // 预取窗口开到了 30 天，后台列表却没必要渲染 30 张缩略图：只列最近 10 天，
      // "源站已经放到哪天"交给 meta.frontier 讲。
      const rows = Math.min(10, ahead);
      return json({
        today: String(parts.key),
        // 回看 3 天：源站今天放错时，昨天往往也还是同一张
        days: await calDays(env, dkAdd(parts.key, -3), 3 + rows + 1),
        warn: await calWarnOf(env, parts.key),
        meta: await calMeta(env)
      });
    }

    if (path === '/api/cal/force' && request.method === 'POST') {
      // 后台"强制补图"：清掉 nextBatch（跨月 24h 重试、或已排好的 everyDays 间隔），
      // 立刻跑一轮预取把未来整月补进来，再重建快照，让后台/设备当场看到新清单。
      const cfg = await loadConfig(env);
      const cleared = await forceNextBatch(env);
      const parts = cnDateParts(Date.now());
      const r = await prefetchCalendar(env, {
        today: parts.key,
        template: cfg.lock.calendarTmpl,
        ahead: cfg.lock.calAhead,
        everyDays: cfg.lock.calEveryDays
      });
      const screen = await rebuild(env, cfg, 'cal-force', url.origin);
      return json({
        ok: !r.failed, cleared: cleared.cleared, prevNextBatch: cleared.prev || 0,
        days: (r.days || []).length, frontier: r.frontier || 0, misses: r.misses || 0,
        err: r.err || '', hash: screen.contentHash
      });
    }

    if (path === '/api/cal/set' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return badJson();
      const d = String(body.d || '').trim();
      if (!/^\d{8}$/.test(d)) return json({ error: '日期要写成 8 位 YYYYMMDD' }, 400);
      const parts = cnDateParts(Date.now());
      const off = dkDiffDays(parts.key, Number(d));
      // 只允许覆盖今天前后 31 天：手滑填成 19700101 会在 KV 里留一格谁都取不到的孤儿数据
      if (off < -31 || off > 31) return json({ error: '只能覆盖 ' + parts.key + ' 前后 31 天内的日期' }, 400);
      const b64 = String(body.b64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!b64) return json({ error: '没有图片数据' }, 400);
      if (b64.length > CAL_MAX_BYTES * 1.4) return json({ error: '单张不能超过 ' + (CAL_MAX_BYTES / 1024 / 1024) + 'MB' }, 400);
      let bytes;
      try {
        bytes = b64ToBytes(b64);
      } catch (e) {
        return json({ error: 'base64 不可解析' }, 400);
      }
      const kind = imageKind(bytes);
      if (!kind) return json({ error: '只认 jpeg / png' }, 400);
      // 下限与代取路径同口径（8KB）：几百字节的"图"多半是错误页，塞进去屏上就是坏图
      if (bytes.length < 8000) return json({ error: '图片过小（<8KB），不像一张日历卡' }, 400);
      // 备注留到 120 字：中文一句话刚好写得下"哪张是副本、真图取自哪格"，60 字会截在半句上
      const r = await putCalOverride(env, Number(d), bytes, kind, String(body.note || '').slice(0, 120));
      // 覆盖要当天就进设备离线清单：只打快照补丁，不抓外部源（同传推送图那条路）
      return json({ ok: true, dk: r.dk, size: r.size, hash: await refreshCalLocks(env) });
    }

    if (path === '/api/cal/delete' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const d = String((body && body.d) || '').trim();
      if (!/^\d{8}$/.test(d)) return json({ error: '日期要写成 8 位 YYYYMMDD' }, 400);
      const cfg = await loadConfig(env);
      // 带上模板：删掉人工那张后立刻按源站重取这一天，别让它空到下一次批次（最远 5 天后）
      const r = await delCalDay(env, Number(d), {
        template: cfg.lock.calendarTmpl,
        ahead: cfg.lock.calAhead,
        everyDays: cfg.lock.calEveryDays
      });
      return json({ ok: true, reprobe: r.reprobe, err: r.err || '', hash: await refreshCalLocks(env) });
    }

    // 拿未保存的 Provider 草稿直接试一次，用户不用先存再验
    if (path === '/api/providers/test' && request.method === 'POST') {
      const draft = await readJsonBody(request);
      if (!draft) return badJson();
      const config = await loadConfig(env);
      const q = normalize(Object.assign({}, config, { quota: [draft] })).quota[0];
      // 缺 id 的新行会被 normalize 过滤掉；不拦就会拿 undefined 去抓，最后 row.err 崩在 500
      if (!q) return json({ error: 'Provider 缺少 id，无法测试' }, 400);
      const res = await collectQuota({ quota: [q], quotaVisible: 1, quotaRotateEveryMin: 60 }, Date.now());
      const row = (res && Array.isArray(res.rows) && res.rows[0]) || { err: 'Provider 没有返回结果' };
      return json({ ok: !row.err, row: row });
    }

    // 额度路径探测：拿还没保存的 url/headers 真发一次 GET，把返回 JSON 摊成
    // "点号路径 + 值"的清单回给界面点选。用户填错路径多半是因为在数嵌套层数，
    // 这张表把数层数这一步省掉。
    if (path === '/api/quota/probe' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return badJson();
      return json(await probeQuota(body));
    }

    // 从 Worker 的网络位置复验每个源到底通不通（本机网络不可信，这个才是准的）
    if (path === '/api/probe') {
      const config = await loadConfig(env);
      const nowMs = Date.now();
      const parts = cnDateParts(nowMs);
      const out = { sources: [], weather: null, calendar: null, at: Math.floor(nowMs / 1000) };
      out.sources = await Promise.all(config.sources.map(async s => {
        const t0 = Date.now();
        try {
          const items = parseFeed(await fetchText(s.url, 6500), s.name);
          return { name: s.name, url: s.url, ok: items.length > 0, items: items.length, ms: Date.now() - t0 };
        } catch (e) {
          return { name: s.name, url: s.url, ok: false, error: String(e.message || e), ms: Date.now() - t0 };
        }
      }));
      try { out.weather = await fetchWeatherAny(config.location.lat, config.location.lon, qweatherConfig(env)); }
      catch (e) { out.weather = { error: String(e.message || e) }; }
      // 豆瓣不在 sources 里（它不是 RSS），但一样会挂、会被限流，所以复验时要单独报一句
      if (config.douban && config.douban.on) {
        const t0 = Date.now();
        try {
          const d = await fetchDouban(config.douban, 6500);
          out.douban = { ok: d.items.length > 0, items: d.items.length, error: d.error || '', ms: Date.now() - t0, sample: d.items.slice(0, 3) };
        } catch (e) { out.douban = { ok: false, error: String(e.message || e), ms: Date.now() - t0 }; }
      }
      out.calendar = await probeCalendar(renderTpl(config.lock.calendarTmpl, {
        year: String(parts.y), mmdd: String(parts.md), date: String(parts.key)
      }));
      return json(out);
    }
  }

  return new Response('not found', { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      // 兜底：任何没预料到的异常都回一份合法 JSON，后台至少能显示原因，
      // 不会只拿到一句 Cloudflare 的 1101。日志照常记，方便回看。
      try {
        await pushLog(env, { ts: Math.floor(Date.now() / 1000), reason: 'http-error', error: String((e && e.message) || e) });
      } catch (_) { }
      return json({ error: '服务器内部错误', detail: String((e && e.message) || e) }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    try {
      const config = await loadConfig(env);
      // 预取按 nextBatch 节流：不到期就是零请求，到期才补一批未来真图进 KV。
      // 放在 rebuild 之前跑，这样同一轮快照里的 lock.cal.days 就是刚算好的清单。
      try { await warmCalCache(env, config); } catch (e) { /* 预取挂了不影响聚合出屏 */ }
      await rebuild(env, config, 'cron:' + controller.cron);
    } catch (e) {
      await pushLog(env, { ts: Math.floor(Date.now() / 1000), reason: 'cron-error', error: String(e && e.message || e) });
    }
  }
};
