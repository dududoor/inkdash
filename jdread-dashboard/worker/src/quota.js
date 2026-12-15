// 额度 Provider 插件框架。
// 约定：每个 provider 输出 {unit, used, total, resetAt}，缺字段就显示"—"，绝不抛错。
// 新增一个服务 = 在配置页填一条 json，不需要改代码（type=json 的通用抓取器）。

import { rngOf, dayKey, fnv1a } from './seed.js';

// {{date}} {{year}} {{mmdd}} {{ts}} —— 够用于绝大多数带日期的接口
export function renderTpl(tpl, ctx) {
  return String(tpl).replace(/\{\{(\w+)\}\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m));
}

function dig(obj, path) {
  if (!path) return undefined;
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function num(v) {
  if (v == null) return null;
  const n = typeof v === 'string' ? parseFloat(v.replace(/[, ]/g, '')) : v;
  return Number.isFinite(n) ? n : null;
}

// json provider 和后台"探测"必须走同一个出口，否则会出现探测通、抓取不通却查不出差别。
// 只发 GET：POST 型用量接口接不了，这是设计上的取舍，不是漏写。
// 协议白名单是必须的：这个端口默认对内网敞开，不能让人拿它去读 file:// 之类的其它协议。
function reqHeaders(cfg, tpl) {
  const h = { 'User-Agent': 'JDReadScreen/1.0', Accept: 'application/json' };
  Object.keys(cfg.headers || {}).forEach(k => { h[k] = renderTpl(cfg.headers[k], tpl); });
  return h;
}

// undici 把所有传输层失败都压成一句 "fetch failed"，真正的原因在 e.cause 里。
// 探测/试抓这两个按钮存在的意义就是告诉用户"为什么不通"，所以必须把 cause 摊开，
// 否则境内访问 GitHub 一类接口抖动时，界面上只能看到一句没用的 fetch failed。
const CAUSE_HINT = {
  ENOTFOUND: '域名解析不出来，检查 URL 拼写',
  EAI_AGAIN: 'DNS 临时抽风，重试一次',
  ECONNREFUSED: '对方端口没监听（或被防火墙拒）',
  ECONNRESET: '连接被重置，多半是被中间设备掐了',
  ECONNABORTED: '连接中途被断',
  ETIMEDOUT: '连不上，超时',
  CERT_HAS_EXPIRED: '对方证书过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: '对方是自签证书，抓取端不信任',
  UND_ERR_SOCKET: 'socket 被对端关掉，多半是 HTTP/1.1 keep-alive 撞上了'
};

function whenFetchFailed(e, url, capMs) {
  const host = String(url).replace(/^https?:\/\//, '').split(/[\/?]/)[0];
  const c = e && e.cause;
  // 有 cause 才翻译，没有就原样带回，免得把一个本来就清楚的错误改成绕圈的话
  if (!c) return e instanceof Error ? e : new Error('抓取失败：' + String((e && e.message) || e));
  const code = c.code || c.errno || '';
  const hint = CAUSE_HINT[code];
  const detail = String(c.message || c.code || e.message || '');
  return new Error('连不上 ' + host + '：' + (code ? code + ' ' : '') + (hint || detail)
    + '（' + capMs + 'ms 内）');
}

async function fetchJson(url, headers, timeoutMs) {
  if (!/^https?:/i.test(String(url))) throw new Error('只允许 http(s) 地址');
  const ctl = new AbortController();
  // 上限 30s：timeoutMs 是界面上能填的数，不能拿它长期占住一次聚合
  const capMs = Math.min(30000, Number(timeoutMs) || 7000);
  let timedOut = false;
  const t = setTimeout(() => { timedOut = true; ctl.abort(); }, capMs);
  let r, text;
  try {
    // 只把 fetch/text 这两步包进错误翻译里：下面 HTTP 状态码、超大响应是业务错误，
    // 它们的文案不能被 whenFetchFailed 二次改写（比如正文里带 "aborted" 就被误判）。
    r = await fetch(url, { headers, signal: ctl.signal });
    text = await r.text();
  } catch (e) {
    if (timedOut) throw new Error('超时：' + capMs + 'ms 内没等到响应（可加大"超时ms"）');
    throw whenFetchFailed(e, url, capMs);
  } finally {
    clearTimeout(t);
  }
  if (!r.ok) throw new Error('HTTP ' + r.status + (text ? '：' + text.slice(0, 120).replace(/\s+/g, ' ') : ''));
  // 登录页、网关错误页常常是几百 KB 的 HTML，不拦就会拿一大坨去 JSON.parse
  if (text.length > 2000000) throw new Error('响应过大 ' + text.length + 'B，不像接口');
  return { text, type: r.headers.get('content-type') || '' };
}

const PROVIDERS = {
  // 示范 1：合成数据。按"服务 id + 天"做种子，所以一天内稳定、跨天会变，
  // 用来演示航班板翻转和低额度反白，不需要任何账号。
  demo(cfg, ctx) {
    const rnd = rngOf('demo-' + cfg.id + '-' + ctx.dk);
    const total = num(cfg.total) || 1000;
    const used = Math.round(total * (0.05 + rnd() * 0.9));
    return { unit: cfg.unit || 'Cr', used, total, resetAt: cfg.resetAt || '每月1日' };
  },

  // 手填。给"只有网页后台、Cookie 几周就过期"或者压根没有接口的服务兜底：
  // 宁可数字几天不动，也不要屏上一直显示 demo 的随机数。
  manual(cfg) {
    return { unit: cfg.unit || '', used: num(cfg.used), total: num(cfg.total), resetAt: cfg.resetAt || '' };
  },

  // 示范 2：通用 JSON 抓取。填 url + 取值路径即可对接任何有开放用量接口的服务。
  async json(cfg, ctx) {
    const url = renderTpl(cfg.url, ctx.tpl);
    const { text } = await fetchJson(url, reqHeaders(cfg, ctx.tpl), cfg.timeoutMs);
    const j = JSON.parse(text);
    let used = num(dig(j, cfg.usedPath));
    const total0 = num(dig(j, cfg.totalPath)) ?? num(dig(j, 'total'));
    const remain = num(dig(j, cfg.remainPath));
    // 已用/总额这两个数缺任意一个，都能靠"剩余"补出来：现实接口只给其中两个的占多数
    // （只给剩余+总额的、只给已用+剩余的、只给已用+总额的都有）。
    // 之前只写了"总额+剩余→已用"这一半，导致填已用+剩余的服务直接判失败。
    const total = total0 != null ? total0 : (used != null && remain != null ? used + remain : null);
    if (used == null && total != null && remain != null) used = total - remain;
    return {
      unit: cfg.unit || dig(j, cfg.unitPath) || '',
      used,
      total,
      resetAt: renderTpl(cfg.resetAtPath ? String(dig(j, cfg.resetAtPath) || cfg.resetAt) : (cfg.resetAt || ''), ctx.tpl)
    };
  }
};

// 单个 provider 失败不影响其他：返回 stale 值 + 错误信息
async function one(cfg, ctx) {
  const fn = PROVIDERS[cfg.type] || PROVIDERS.demo;
  try {
    const r = await fn(cfg, ctx);
    if (r == null || r.total == null) throw new Error('缺少 total/used');
    const left = Math.max(0, r.total - (r.used || 0));
    return {
      id: cfg.id, name: cfg.name || cfg.id, on: cfg.on !== false,
      unit: r.unit || '', used: r.used || 0, total: r.total, left,
      pct: r.total > 0 ? Math.round(left / r.total * 100) : 0,
      resetAt: r.resetAt || '', err: ''
    };
  } catch (e) {
    const last = ctx.prev && ctx.prev[cfg.id];
    return {
      id: cfg.id, name: cfg.name || cfg.id, on: cfg.on !== false,
      unit: (last && last.unit) || '', used: last ? last.used : 0, total: (last && last.total) || 0,
      left: last ? last.left : 0, pct: last ? last.pct : 0,
      resetAt: (last && last.resetAt) || '', err: String(e.message || e), stale: !!last
    };
  }
}

// URL 里的 {{date}}/{{year}}/{{mmdd}}/{{md}}/{{ts}} 取值。带日期接口按东八区日界算。
function tplOf(nowMs) {
  const dk = dayKey(nowMs, 480);
  return {
    dk,
    tpl: {
      date: String(dk),
      year: String(Math.floor(dk / 10000)),
      mmdd: String(dk).slice(4),
      md: String(dk).slice(6),
      ts: String(Math.floor(nowMs / 1000))
    }
  };
}

// 并发拉全部，返回 {rows, byId}
export async function collectQuota(config, nowMs) {
  const ctx = Object.assign(tplOf(nowMs), { prev: (config && config._last) || {} });
  const list = (config.quota || []).filter(c => c && c.id);
  const settled = await Promise.all(list.map(c => one(c, ctx)));
  const byId = {};
  settled.forEach(r => { byId[r.id] = r; });
  return { rows: settled, byId };
}

// 屏上只显示 3 行，多出来的按时间轮转。翻转本身放在设备端做（绝对时间槽），
// 服务端只负责给出"一天内顺序恒定"的池子：顺序跨天才会变，同一天每次重建一模一样，
// 这样 flapboard 的 band hash 不会因为轮播而抖动，脏区判定才有意义。
export function rotationOrder(rows, config, nowMs) {
  const on = rows.filter(r => r.on);
  const visible = Math.max(1, Math.min(6, Number(config.quotaVisible) || 3));
  const everyMin = Math.max(1, Number(config.quotaRotateEveryMin) || 10);
  const offset = on.length ? fnv1a('rot-' + dayKey(nowMs, 480)) % on.length : 0;
  const pool = on.map((_, i) => on[(i + offset) % on.length]);
  return { pool, visible, everyMin };
}

/**
 * 把任意 JSON 摊成"点号路径 + 值"的清单，路径写法与 dig() 认的完全一致（数组用数字下标）。
 * 存在的意义：让人对着原始 JSON 数嵌套层数极易数错，摊平成一张表就能直接挑。
 * bad 标记那些"摊得出来但 dig() 读不回去"的路径 —— 键名带点或带空格时，
 * 按点切分就会切错，这种行在界面上要显式标灰，不能让人误填。
 */
export function leafPaths(json, maxLeaves) {
  const cap = Math.max(1, Math.min(1000, maxLeaves || 200));
  const out = [];
  // "像个数量"而不是"能被 parseFloat"：num('2026-11-01') 会得到 2026，
  // 拿它当筛选条件会把一堆日期顶到额度候选的最前面。
  const looksNum = v => typeof v === 'number'
    || (typeof v === 'string' && /^[-+]?[\d,]*\.?\d+\s*(%|次|点|个|tok(ens?)?|cr(edits?)?)?$/i.test(v.trim()));
  const fmt = v => {
    if (v === null) return 'null';
    if (typeof v === 'object') return Array.isArray(v) ? '[]' : '{}';
    const s = String(v);
    return s.length > 60 ? s.slice(0, 60) + '…' : s;
  };
  (function walk(v, p, bad) {
    if (out.length >= cap) return;
    if (v !== null && typeof v === 'object') {
      const ks = Array.isArray(v) ? v.map((_, i) => String(i)) : Object.keys(v);
      if (!ks.length) { out.push({ path: p, value: fmt(v), isNum: false, bad }); return; }
      for (let i = 0; i < ks.length && out.length < cap; i++) {
        const k = ks[i];
        walk(v[k], p ? p + '.' + k : k, bad || k === '' || /[.\s]/.test(k));
      }
      return;
    }
    out.push({ path: p, value: fmt(v), isNum: looksNum(v), bad });
  })(json, '', false);
  return { leaves: out, cut: out.length >= cap };
}

// 后台"探测"：拿还没保存的草稿真发一次请求，返回叶子路径清单 + 原文头部，
// 让用户看着清单点路径，而不是先存配置再等下一次聚合才知道填错了。
export async function probeQuota(input, nowMs) {
  const cfg = input || {};
  const { tpl } = tplOf(nowMs || Date.now());
  const url = renderTpl(cfg.url, tpl);
  const t0 = Date.now();
  const out = { url, ok: false, ms: 0, contentType: '', bytes: 0, error: '', leaves: [], cut: false, preview: '' };
  try {
    const { text, type } = await fetchJson(url, reqHeaders(cfg, tpl), cfg.timeoutMs);
    out.contentType = type;
    out.bytes = text.length;
    out.preview = text.slice(0, 1200);
    const flat = leafPaths(JSON.parse(text));
    out.leaves = flat.leaves;
    out.cut = flat.cut;
    out.ok = true;
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  out.ms = Date.now() - t0;
  return out;
}
