// 局域网开发后端：把 Cloudflare Worker 的原样跑起来给设备用。
// 设备是 Android 4.4，证书库没有现代根，所以 P2 阶段先用 HTTP + 内网 IP 验证渲染与局刷。
// 用法: ELECTRON_RUN_AS_NODE=1 <node> worker/dev-server.mjs [端口]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './src/index.js';
import { collectBackup, backupFileName } from './src/backup.js';
import { watchdogAct } from './src/watchdog.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const KV = path.join(ROOT, '.dev', 'kv');
const PUBLIC = path.join(ROOT, 'public');
const BACKUP_DIR = path.join(ROOT, '..', 'runtime', 'backups');
const BACKUP_KEEP = 30;
fs.mkdirSync(KV, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

// Windows 文件名不允许冒号，而日历缓存的键是 calcache:20261030
const kvFile = k => path.join(KV, k.replace(/[^a-zA-Z0-9._-]/g, '_') + '.txt');

// 5MB 的图片 base64 约 6.7MB；16MB 足够所有正常接口，又能挡住误发的整目录/超大文件。
// 以前是把请求体无条件读完再进鉴权，一个不带头的大请求就能把 dev 进程吃满内存。
const MAX_BODY = 16 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let bad = false;
    req.on('data', c => {
      if (bad) return; // 已经超限：继续把剩余字节读掉，好让 413 能正常写回
      size += c.length;
      if (size > MAX_BODY) {
        bad = true;
        const err = new Error('请求体超过 ' + Math.round(MAX_BODY / 1024 / 1024) + 'MB');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!bad) resolve(Buffer.concat(chunks)); });
    req.on('error', e => { if (!bad) { bad = true; reject(e); } });
  });
}

const env = {
  DB: {
    async get(k) {
      try { return fs.readFileSync(kvFile(k), 'utf8'); } catch (e) { return null; }
    },
    async put(k, v) {
      // 掉电/强杀时不能留下半截 JSON：先写临时文件再原子改名
      const f = kvFile(k);
      const tmp = f + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
      fs.writeFileSync(tmp, v);
      fs.renameSync(tmp, f);
    },
    async delete(k) { try { fs.unlinkSync(kvFile(k)); } catch (e) { } },
    // 预取批次要按前缀扫 calcache:* 删旧天；没有 list 时那些缓存会永远留在盘上。
    // 返回的是落盘后的键名（冒号已被换成下划线），delete 再 sanitize 一次仍是同一个文件。
    async list(opts) {
      const prefix = String((opts && opts.prefix) || '').replace(/[^a-zA-Z0-9._-]/g, '_');
      let names = [];
      try { names = fs.readdirSync(KV); } catch (e) { return { keys: [] }; }
      return {
        keys: names
          .filter(n => n.endsWith('.txt') && n.startsWith(prefix))
          .map(n => ({ name: n.slice(0, -4) }))
      };
    }
  },
  ASSETS: {
    async fetch(req) {
      const name = new URL(req.url).pathname.replace(/^\/+/, '') || 'admin.html';
      const file = path.join(PUBLIC, name);
      if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) return new Response('not found', { status: 404 });
      return new Response(fs.readFileSync(file), {
        headers: { 'Content-Type': name.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' }
      });
    }
  },
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
  ADMIN_OPEN: '1',
  // 和风天气凭证与本机常驻进程同源：从启动环境读，不落 KV、不进配置页。
  // 没配就自动退回 Open-Meteo / wttr.in，功能不受影响。
  QWEATHER_HOST: process.env.QWEATHER_HOST || '',
  QWEATHER_KID: process.env.QWEATHER_KID || '',
  QWEATHER_UID: process.env.QWEATHER_UID || '',
  QWEATHER_SUB: process.env.QWEATHER_SUB || '',
  QWEATHER_KEY: process.env.QWEATHER_KEY || '',
  QWEATHER_KEY_B64: process.env.QWEATHER_KEY_B64 || '',
  QWEATHER_KEY_DER: process.env.QWEATHER_KEY_DER || '',
  KV: null
};

const ctx = { waitUntil: p => p.catch(e => console.error('waitUntil:', e && e.message)) };

// serve.ps1 现在用 cmd 直接重定向日志，没有 PowerShell 帮忙加时间戳，这里自己带上
const ts = () => new Date().toTimeString().slice(0, 8);
const say = (...a) => console.log(ts(), ...a);

// ---------------------------------------------------------------- 每日备份
// 一天一份、同日重跑覆盖；保留最近 30 份。备份读的是 KV 文件本身，
// 所以 cron 聚合写快照时也不需要停服。
const BACKUP_NAME_RE = /^jdread-\d{8}\.json$/;
let backupLast = { at: 0, ok: false, reason: '', name: '', bytes: 0, error: '' };
let backupChain = Promise.resolve();

function listBackupFiles() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter(n => BACKUP_NAME_RE.test(n))
      .map(n => {
        const st = fs.statSync(path.join(BACKUP_DIR, n));
        return { name: n, bytes: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch (e) {
    return [];
  }
}

function trimBackups(files) {
  let removed = 0;
  files.slice(BACKUP_KEEP).forEach(f => {
    try { fs.unlinkSync(path.join(BACKUP_DIR, f.name)); removed++; } catch (e) { }
  });
  return removed;
}

function backupStatus() {
  const files = listBackupFiles();
  const today = backupFileName(new Date());
  const latest = files[0] || null;
  return {
    dir: BACKUP_DIR,
    retention: BACKUP_KEEP,
    count: files.length,
    totalBytes: files.reduce((s, f) => s + f.bytes, 0),
    todayDone: files.some(f => f.name === today),
    todayName: today,
    latest: latest ? { name: latest.name, bytes: latest.bytes, at: new Date(latest.mtime).toISOString() } : null,
    lastRun: backupLast
  };
}

async function writeBackup(reason) {
  const t0 = Date.now();
  try {
    const data = await collectBackup(env);
    data.backupAt = new Date().toISOString();
    data.reason = reason || 'daily';
    const name = backupFileName(new Date());
    const text = JSON.stringify(data);
    const tmp = path.join(BACKUP_DIR, name + '.tmp');
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, path.join(BACKUP_DIR, name));
    const removed = trimBackups(listBackupFiles());
    backupLast = { at: Math.floor(Date.now() / 1000), ok: true, reason: data.reason, name: name, bytes: Buffer.byteLength(text), error: '' };
    say('备份完成', name, Math.round(data.stats.bytes / 1024) + 'KB 原始', (Date.now() - t0) + 'ms', removed ? '清理旧备份 ' + removed + ' 份' : '');
    return backupStatus();
  } catch (e) {
    backupLast = { at: Math.floor(Date.now() / 1000), ok: false, reason: reason || 'daily', name: '', bytes: 0, error: String((e && e.message) || e) };
    say('备份失败：', (e && e.message) || e);
    throw e;
  }
}

function ensureDailyBackup(reason, force) {
  const run = backupChain.then(async () => {
    const name = backupFileName(new Date());
    if (!force && fs.existsSync(path.join(BACKUP_DIR, name))) return backupStatus();
    return writeBackup(reason);
  });
  backupChain = run.then(() => { }, () => { });
  return run;
}

function readBackup(name) {
  if (!BACKUP_NAME_RE.test(name)) return null;
  const f = path.join(BACKUP_DIR, name);
  try { return fs.readFileSync(f); } catch (e) { return null; }
}

// ------------------------------------------------------------------ 定时聚合
// 线上 cron 是 */10（wrangler.toml），本机没有触发器：不自己按节奏敲，`scheduled()` 就
// 永远不跑，日历预取批次和源站自检跟着一起冻住（10-19～10-29 实测 realDays 停在 10/25）。
// 一次只允许一个在跑：网络抖时 rebuild 可能超过 10 分钟，别让它们叠着写快照。
let cronBusy = false;
async function runCron(tag) {
  if (cronBusy) { say('定时聚合跳过（上一轮还没结束）', tag); return; }
  cronBusy = true;
  const t0 = Date.now();
  try {
    await worker.scheduled({ cron: 'dev-' + tag }, env, ctx);
    say('定时聚合完成', tag, (Date.now() - t0) + 'ms');
  } catch (e) {
    console.error('定时聚合失败(' + tag + '):', (e && e.message) || e);
  } finally {
    cronBusy = false;
  }
}

env.BACKUP = {
  status: async () => backupStatus(),
  run: async reason => ensureDailyBackup(reason || 'manual', true),
  read: async name => readBackup(name)
};

// ------------------------------------------------------------------ 挂死自愈
// 判死只信 /api/health：它不走快照锁，锁被占死时也照常应答（走进程内调用，不占端口）。
// poke=先补敲一轮聚合（休眠错过几轮是常态，别浪费一次重启）；kill=自己退出，
// 交给 serve.ps1 的循环拉起干净进程。逻辑本体在 src/watchdog.js，那边有测试。
const BOOT_SEC = Math.floor(Date.now() / 1000);
let wdState = { lastPokeSec: 0, pokes: 0, failStreak: 0 };
async function probeHealth() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await worker.fetch(new Request('http://watchdog.local/api/health', { signal: ctl.signal }), env, ctx);
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}
async function watchdogTick() {
  const nowSec = Math.floor(Date.now() / 1000);
  const a = watchdogAct(await probeHealth(), wdState, nowSec, nowSec - BOOT_SEC);
  wdState = a.st;
  if (a.action === 'poke') {
    say('看门狗：' + a.why, 'watchdog');
    runCron('watchdog');
  } else if (a.action === 'kill') {
    say('看门狗判死，退出让常驻脚本重启：' + a.why, 'watchdog');
    console.error('[watchdog] 主动退出 pid=' + process.pid + ' —— ' + a.why);
    setTimeout(() => process.exit(43), 300); // 300ms：让上面两行先落进日志
  }
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  const reply = (status, text) => {
    try {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(text);
    } catch (e) { /* 客户端已断开 */ }
  };
  try {
    let body = undefined;
    if (!['GET', 'HEAD'].includes(req.method)) {
      const raw = await readBody(req);
      body = raw.length ? raw : undefined;
    }
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const request = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
      body
    });
    let response;
    try {
      response = await worker.fetch(request, env, ctx);
    } catch (e) {
      console.error('handler 崩了:', e);
      response = new Response('server error: ' + e.message, { status: 500 });
    }
    const buf = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(buf);
    if (url.pathname !== '/screen.json' || Date.now() - t0 > 3000) {
      say(req.method, url.pathname, response.status, (Date.now() - t0) + 'ms');
    }
  } catch (e) {
    if (e && e.status === 413) reply(413, e.message);
    else {
      console.error('请求处理失败:', e);
      reply(400, '请求处理失败: ' + ((e && e.message) || e));
    }
  }
});

const port = Number(process.argv[2] || process.env.PORT || 8787);
server.listen(port, '0.0.0.0', () => {
  say('dev worker: http://0.0.0.0:' + port + '  (screen.json + /admin + /api/*)');
  say('每日备份目录: ' + BACKUP_DIR + '（保留 ' + BACKUP_KEEP + ' 天）');
  // 启动时补当天那份：断电/重启错过零点也能落下；之后每 30 分钟检查是否跨日。
  setTimeout(() => { ensureDailyBackup('startup', false).catch(() => { }); }, 2500);
  setInterval(() => { ensureDailyBackup('daily', false).catch(() => { }); }, 30 * 60 * 1000).unref();
  // 与线上同节奏的定时聚合（预取批次 + 源站自检 + 快照重建）
  setTimeout(() => runCron('startup'), 8000);
  setInterval(() => runCron('interval'), 10 * 60 * 1000).unref();
  // 每 60 秒问一次自己"还活着吗"：连续陈旧→补敲，补不动→自杀让 serve.ps1 拉起新进程
  setInterval(() => { watchdogTick().catch(e => console.error('看门狗异常:', e)); }, 60 * 1000).unref();
  say('看门狗已武装：每 60s 查 /api/health，陈旧→补敲一轮，判死→退出码 43 交给常驻脚本', 'watchdog');
});
