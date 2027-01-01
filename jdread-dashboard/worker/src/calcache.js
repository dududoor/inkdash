// 单向历"预取缓存"：单向历有实体版、提前一年开卖，图其实早就做好了，服务器上只是
// 分批放出来（2026-11-06 实测已放到"今天+29"）。那就一次抓一整月、按天存进 KV，
// 设备提前落盘。等那天真到了，屏上是本地文件，上游一次都不用再碰 ——
// 当天那个 url 就算 404，也饿不着这一格。
//
// 两个坑：
// ① 站点"提前放出来的未来图"往往是把最近一张真图复制过去占位（2026-10-19 实测：
//    10/29 可访问、内容却仍是 10/28 那张）。所以"可访问 ≠ 已上线"，必须用字节哈希判
//    真伪：某天 D 的图若和它前面最近的已知真图逐字节相同，就是占位，不算到手，
//    下个批次再复核。真图才存进 KV（占位只记哈希，省 KV 体积）。
// ② 反过来，404 也不代表后面全空 —— 源站会漏放某天（20261104 至今仍是 404）。
//    所以撞上 404 要跳过继续往后探，连吃 MAX_GAP_RUN 天才认定是放图前沿。

import { fnv1a } from './seed.js';
import { renderTpl } from './quota.js';

const CAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const CAL_PREFIX = 'calcache:';
const CAL_MIN_BYTES = 8000;

export function calKey(dk) {
  return CAL_PREFIX + dk;
}

// dayKey 就是东八区日的整数 YYYYMMDD；用 UTC 造再读 UTC，不掺时区，纯日期加减。
export function dkAdd(dk, n) {
  const y = Math.floor(dk / 10000), m = Math.floor(dk / 100) % 100, d = dk % 100;
  const dt = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return dt.getUTCFullYear() * 10000 + (dt.getUTCMonth() + 1) * 100 + dt.getUTCDate();
}

// 两个 YYYYMMDD 相差几天（b - a，可为负）。按 UTC 日历日做减法，不掺时区。
function dkDiffDays(a, b) {
  const dayNo = n => Date.UTC(Math.floor(n / 10000), Math.floor(n / 100) % 100 - 1, n % 100) / 86400000;
  return Math.round(dayNo(b) - dayNo(a));
}

function bytesToBinary(u8) {
  let s = '';
  const CH = 0x8000; // 分块，避免 fromCharCode.apply 在大数组上爆栈
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CH, u8.length)));
  }
  return s;
}

// 内容指纹统一成字符串：KV 里的 hash 读回来是数字还是字符串都可能（历史条目两种都写过），
// 判定全靠 ===，混类型会让"今天=昨天"这种最该报的情况永远比不中（2026-10-29 自检首跑踩到）。
export function hashBytes(u8) {
  return String(fnv1a(bytesToBinary(u8)));
}

function bytesToB64(u8) {
  return btoa(bytesToBinary(u8));
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// 与 index.js 的 calendarBytes、collect.js 的 probeCalendar 同口径的四重校验：
// 状态码 / 体积 / JPEG|PNG 魔数；CDN 证书坏时 https 传输层失败才降级 http 再试一次，
// 拿到合法 HTTP 响应（如缺图的 478）不再换协议。校验一步不放水。
async function fetchCal(url, timeoutMs) {
  const cands = [url, url.replace(/^https:/i, 'http:')];
  const cap = Math.min(30000, Number(timeoutMs) || 12000);
  let lastErr = '';
  for (let i = 0; i < cands.length; i++) {
    if (i && cands[i] === cands[0]) break;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), cap);
    try {
      const r = await fetch(cands[i], { headers: { 'User-Agent': CAL_UA }, signal: ctl.signal });
      // miss = 拿到了合法的 HTTP 应答，只是这张还不存在 / 不是图（源站缺图时回 404 或一小段 JSON）。
      // 这类答案不用换协议再敲一次（注释里那条口径），也不该按上游抖动 6 小时后再来：
      // 它就是"这天还没上线"，按正常批次节奏复核即可。
      if (!r.ok) return { ok: false, err: '上游 ' + r.status, miss: true };
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.byteLength < CAL_MIN_BYTES) return { ok: false, err: '上游内容过小 ' + buf.byteLength, miss: true };
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      if (!isJpeg && !isPng) return { ok: false, err: '上游不是图片', miss: true };
      return { ok: true, bytes: buf, kind: isJpeg ? 'image/jpeg' : 'image/png', url: cands[i] };
    } catch (e) {
      const c = e && e.cause;
      // 只有传输层炸了（证书/超时/DNS）才降级 http 再试一次，也才值得短间隔重试
      lastErr = (c && (c.errno || c.code) ? String(c.errno || c.code) + ' ' : '') + String((e && e.message) || e);
    } finally {
      clearTimeout(t);
    }
  }
  return { ok: false, err: lastErr || '上游不可达', miss: false };
}

async function readMeta(env) {
  try {
    const raw = await env.DB.get(CAL_PREFIX + 'meta');
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

async function writeMeta(env, meta) {
  await env.DB.put(CAL_PREFIX + 'meta', JSON.stringify(meta));
}

// 某一天的缓存条目（真图 / 占位 / 人工覆盖都存这里），脏数据一律当"没有"。
async function readEntry(env, dk) {
  try {
    const raw = await env.DB.get(calKey(dk));
    const e = raw ? JSON.parse(raw) : null;
    return e && typeof e === 'object' ? e : null;
  } catch (e) {
    return null;
  }
}

function calUrl(ctx, dk) {
  return renderTpl(ctx.template, {
    year: String(Math.floor(dk / 10000)),
    mmdd: String(dk).slice(4),
    date: String(dk)
  });
}

// 把 realDays 排成去重升序的字符串清单（人工覆盖/撤销也要按同一口径维护）
function normDays(list) {
  return Array.from(new Set((Array.isArray(list) ? list : []).map(String)))
    .filter(s => /^\d{8}$/.test(s)).sort();
}

// 按天的内容指纹表，只保留今天前后 HASH_SPAN 天：批次换窗口、跨月跨年都自然淘汰旧项，
// 不让 meta 无限长大（meta 每轮快照都要读）。
function normHashes(obj, today) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  Object.keys(obj).forEach(k => {
    if (!/^\d{8}$/.test(k) || !obj[k]) return;
    const off = Math.abs(dkDiffDays(Number(today), Number(k)));
    if (off <= HASH_SPAN) out[k] = String(obj[k]);
  });
  return out;
}

// 整窗还没攒满时的复核节奏：源站哪天漏放、哪天换批都不固定（20261104 就是漏放的一天，
// 至今仍是 404），窗口没填满就每天补一轮 —— 已存成真图的那天零请求，一轮也就敲两三下。
// 一天一次就够 —— 今天这格另有自检每轮盯着（auditCalendar 探到独立新卡当场入库），
// 批次只负责把未来那几天补上；再密就是在敲站点，不是在做缓存。
const GAP_RETRY_SEC = 24 * 3600;

// 连续几天"没拿到独立真图"就认定撞上了源站的放图前沿，收手。
// 单向历有实体版、提前一年开卖，图其实早就做好了，只是分批放到服务器上：
// 2026-11-06 实测 1106..1205 全是 200、1206 起 404 —— 前沿就是"今天+29"。
// 前沿之外天天敲没意义，而中间的洞（1104 至今仍是 404）不能当成前沿。
const MAX_GAP_RUN = 6;

// 版本表（lock.cal.vers）保留的天数跨度：必须盖得住预取窗口，
// 否则远期那几天设备拿不到版本号，会先按"无版本"的文件名落盘、等进窗后再重下一遍。
const HASH_SPAN = 45;

// 攒满整个窗口（coverDays >= aheadDays，洞和前沿都摸清楚了）才敢歇 everyDays 天；
// 只要还差着天，就每天补一轮 —— 否则装上新版后要干等上一版排下的 5 天班（2026-11-06 实测）。
function tierWait(coverDays, aheadDays, everyDays) {
  return coverDays < aheadDays ? GAP_RETRY_SEC : everyDays * 86400;
}

// 从今天开始，meta.realDays 里连续出现的天数（离线缓冲的实际厚度）。
function leadCoverage(realDays, today) {
  const set = new Set((realDays || []).map(String));
  let n = 0;
  while (set.has(String(dkAdd(today, n))) && n < 31) n++;
  return n;
}

// 一次批量预取：只在 nextBatch 到期后真发请求，已经存成真图的那天一个请求都不发。
// 窗口开一整月（ahead=30）：单向历有实体版、图提前一年就做好了，服务器只是分批放出来
// （2026-11-06 实测源站已放到"今天+29"），多抓几张 = 当天 url 万一 404 也饿不着缓存。
// 撞上 404 不收手（源站会漏放某天，20261104 至今仍是 404），连吃 MAX_GAP_RUN 天才认为摸到前沿。
// 攒满整窗（前沿就是窗口末尾）才歇 everyDays 天；只要还有天没补上就每天一轮，
// 而已存成真图的那天零请求，所以一轮也就敲两三下。
// 窗口没到但存储的节奏比"当前覆盖该有的"还长时照样复核一次：跨天会让覆盖缩水，
// 旧版本写入的 nextBatch 也可能排到 5 天后（2026-11-05/11-06 部署现场就是这样）。
// ctx: { today, template, ahead, everyDays, timeoutMs }
export async function prefetchCalendar(env, ctx) {
  const nowSec = Math.floor((ctx.nowMs || Date.now()) / 1000);
  const meta = await readMeta(env);
  const ahead = Math.max(1, Math.min(31, Number(ctx.ahead) || 7));
  const everyDays = Math.max(1, Math.min(30, Number(ctx.everyDays) || 5));
  if (meta && meta.nextBatch && nowSec < meta.nextBatch
      && meta.nextBatch - nowSec <= tierWait(leadCoverage(meta.realDays, ctx.today), ahead, everyDays)) {
    return { skipped: true, nextBatch: meta.nextBatch, days: meta.realDays || [] };
  }

  const realDays = [];
  // 每天的字节指纹（含占位）：screen.json 拿它当 lock.cal.ver/vers，设备端缓存文件名带上它。
  // 没有这个版本串，后台人工覆盖或源站迟到补图都到不了设备 —— 屏上那格会挂着一整天的旧图
  // （cacheCard 见文件在盘就短路）。这里顺手记下，批次本身一个额外请求都不多发。
  const hashes = normHashes(meta && meta.hashes, ctx.today);
  // 昨天的哈希先垫上：源站会把昨天那张复制进今天的槽位（2026-10-29 实测），
  // 不垫的话 i==0（今天）永远不参与占位判定 —— 判据是"和前面最近一张真图相同"，
  // 今天前面没有图。垫上以后今天的重复也能当场识别，不会再被当真图存进 KV。
  let prevHash = null;
  const yest = await readEntry(env, dkAdd(ctx.today, -1));
  if (yest && yest.hash) prevHash = String(yest.hash);
  let failed = false;
  let failedErr = '';
  // 从今天往后数，第一个"没能拿到独立真图"的下标 = 离线覆盖的尽头。
  let firstGap = -1;
  // 连续"没拿到独立真图"的天数：够多就说明已经摸到源站的放图前沿，别再往后敲
  let gapRun = 0;
  let missDays = 0;

  for (let i = 0; i < ahead; i++) {
    const dk = dkAdd(ctx.today, i);
    const key = calKey(dk);
    let cur = null;
    try {
      const raw = await env.DB.get(key);
      cur = raw ? JSON.parse(raw) : null;
    } catch (e) { /* 脏数据当没有，重抓覆盖 */ }
    if (cur && cur.real) {
      realDays.push(String(dk));
      hashes[String(dk)] = String(cur.hash);
      prevHash = String(cur.hash);
      gapRun = 0;
      continue; // 已经是真图，一个请求都不发
    }

    const url = calUrl(ctx, dk);
    const r = await fetchCal(url, ctx.timeoutMs);
    if (!r.ok) {
      if (firstGap < 0) firstGap = i;
      gapRun++;
      if (!r.miss) {
        // 只有传输层炸了（超时/证书/DNS）才算上游抖动：整窗 6 小时后重来
        failed = true;
        failedErr = r.err;
        break;
      }
      // 源站这天压根还没放（404 / 一小段 JSON）。关键：不能一撞见 404 就收手 ——
      // 实体版的图是整批做好再分批上架的，中间漏放一两天（20261104 至今仍是 404）
      // 不代表更后面也空着，老规则因此把 20 多张早就存在的图全挡在门外。
      missDays++;
      failedErr = r.err; // 最后一次的失败原因，给后台一句"源站有 N 天还没放"配个注
      if (gapRun >= MAX_GAP_RUN) break;
      continue;
    }
    const h = hashBytes(r.bytes);
    hashes[String(dk)] = h;
    // 占位判定：与前面最近一张已知真图逐字节相同 → 站点还没真正上线这天
    if (prevHash != null && h === prevHash) {
      if (firstGap < 0) firstGap = i;
      gapRun++;
      await env.DB.put(key, JSON.stringify({ dk: dk, real: false, hash: h, up: nowSec }));
      if (gapRun >= MAX_GAP_RUN) break;
      continue; // prevHash 不动：站点当前仍在喂前一张真图
    }
    await env.DB.put(key, JSON.stringify({
      dk: dk, real: true, hash: h, kind: r.kind,
      size: r.bytes.length, b64: bytesToB64(r.bytes), up: nowSec
    }));
    realDays.push(String(dk));
    prevHash = h;
    gapRun = 0;
  }

  // 源站实际放到了哪一天（这批里最靠后的那张真图）：后台直接讲"已放到 12-05"，
  // 比只报"离线可取 N 天"更能回答"到底是我没抓到还是站点没放"。
  const frontier = realDays.length ? Number(realDays[realDays.length - 1]) : 0;

  // 收掉 14 天前的旧键：只扫有限回看窗，绝不遍历整个 KV，也不递归任何目录
  for (let k = 14; k <= 14 + HASH_SPAN; k++) {
    try { await env.DB.delete(calKey(dkAdd(ctx.today, -k))); } catch (e) { /* 不存在就是 no-op */ }
  }

  // 攒满整窗才歇几天，否则每天补一轮（理由见 GAP_RETRY_SEC / tierWait）。
  const covered = firstGap < 0 ? ahead : firstGap;
  const nextBatch = failed
    ? nowSec + 6 * 3600
    : nowSec + tierWait(covered, ahead, everyDays);
  await env.DB.put(CAL_PREFIX + 'meta', JSON.stringify({
    nextBatch: nextBatch, lastRun: nowSec, realDays: realDays, failed: failed, err: failedErr,
    // misses = 这批里源站还没放的天数（不是故障）；frontier = 源站当前放到的最后一天
    misses: missDays, frontier: frontier,
    hashes: hashes,
    // 昨天的内容源站不会回头改，哈希留到下批复用，省一次上游请求。
    // 自检门（auditDay/calWarn）故意不带过来：批次刚换过数据，同一轮 warmCalCache 里的
    // auditCalendar 必须重算，否则"迟到上线的真卡"会被旧告警盖住一整天。
    yday: (meta && meta.yday === dkAdd(ctx.today, -1) && meta.yhash) ? Number(meta.yday) : 0,
    yhash: (meta && meta.yday === dkAdd(ctx.today, -1) && meta.yhash) ? String(meta.yhash) : ''
  }));
  return {
    ok: !failed, failed: failed, nextBatch: nextBatch, days: realDays,
    err: failedErr, misses: missDays, frontier: frontier
  };
}

// 给 screen.json 用的"当天可离线取的真图清单"：直接读上一批次写好的 meta，
// 不重新探测（探测在 prefetch 里按批次节流做过了）。
export async function listRealDays(env) {
  const meta = await readMeta(env);
  return (meta && Array.isArray(meta.realDays)) ? meta.realDays : [];
}

// /card.jpg 命中缓存则直接喂字节，让"今天"的轮询也不再打上游。
export async function getCalBytes(env, dk) {
  try {
    const raw = await env.DB.get(calKey(dk));
    if (!raw) return null;
    const e = JSON.parse(raw);
    if (!e || !e.real || !e.b64) return null;
    return { bytes: b64ToBytes(e.b64), kind: e.kind || 'image/jpeg' };
  } catch (e) {
    return null;
  }
}

// ------------------------------------------------------- 人工覆盖 / 每日自检
// 站点会自己把文件放错格子（2026-10-29 实测：`1029.jpg` 是 `1028.jpg` 的逐字节副本、
// 真 29 号卡在 `1030.jpg` 里、30 号那张压根没上线）。这不是"往前挪一天"能修的：
// 源站哪天重复、哪天漏放都不固定，自动挪槽会把错日期固化成规则。所以这里只做两件事：
//   ① 自检（缺卡只报不改）：今天与更早某天逐字节相同 / 今天根本取不到 → 写进 meta 给后台显示；
//      今天确实是独立新卡时顺手收进 KV —— 否则要等下一批（最远 5 天）后台才看得到；
//   ② 人工覆盖：后台把真图塞进指定那天，设备下一轮按 /card.jpg?d= 取到纠正后的图。

function fmtDk(dk) {
  const s = String(dk);
  return /^\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : s;
}

// 某天内容的哈希：优先读 KV 条目，都没有才敲上游一次。
// 真图/人工覆盖直接读 KV；占位条目只代表"那一刻源站还在喂旧图"，卡随时可能补上线 ——
// 所以占位照样回源，否则今天那格会被上一轮的旧结论钉住到下一批（最远 5 天），
// 自检既报不了"迟到上线"也存不下图。
// 回源成功时把字节也带回去 —— 自检就是靠这份当场把当天真卡收进缓存的。
async function hashOfDay(env, dk, ctx) {
  const e = await readEntry(env, dk);
  if (e && e.hash && e.real) {
    return { hash: String(e.hash), src: e.manual ? 'manual' : 'cache' };
  }
  const r = await fetchCal(calUrl(ctx, dk), ctx.timeoutMs);
  if (r.ok) return { hash: hashBytes(r.bytes), src: 'origin', bytes: r.bytes, kind: r.kind };
  // 取不到时退回占位条目里那个指纹（结论仍是"和更早某天同一张"），别把已有信息丢掉
  return e && e.hash
    ? { hash: String(e.hash), src: 'placeholder' }
    : { hash: '', err: r.err };
}

/**
 * 每日一遍的源站自检。`meta.auditDay` 门控：同一天重复调用最多一次回源，所以 cron 每轮都能调。
 * 门控命中后仍要重取今天这张的指纹——卡晚上线时指纹会变，只看日期会把早上的结论留一整天。
 * 今天的图已经在缓存里（正常日）时这次重取读 KV，零请求；还没拿到独立真图（占位或空）才每轮敲一次源站。
 * 探到今天是独立新卡时当场存进 KV（含 realDays / 版本表），后台立刻不再显示"无缓存"，
 * 设备也不用等下一批；缺卡（重复/取不到）仍然只报不改，等人工覆盖。
 * 昨天的哈希一旦拿到就存进 meta（源站不会回头改昨天），正常日通常一个上游请求都不发。
 */
export async function auditCalendar(env, ctx) {
  const nowSec = Math.floor((ctx.nowMs || Date.now()) / 1000);
  const meta = (await readMeta(env)) || {};
  if (meta.auditDay === ctx.today) {
    // 今天的图晚些时候才补上线时，哈希会变；只按日期挡着会让告警停在早上的结论
    const cur = await hashOfDay(env, ctx.today, ctx);
    if (cur.hash && String(cur.hash) === String(meta.auditHash || '')) {
      return { warn: meta.calWarn || '', day: Number(meta.warnDay) || 0, at: Number(meta.auditAt) || 0 };
    }
  }
  let warn = '';
  const t = await hashOfDay(env, ctx.today, ctx);
  if (!t.hash) {
    warn = '源站 ' + fmtDk(ctx.today) + ' 的卡取不到：' + (t.err || '未知原因');
  } else {
    // 只比昨天会漏：源站有时把更早几天的图复制进今天（2026-10-30 实测 1030.jpg
    // 就是 29 号那张，而昨天那格同时被换成了 28 号，逐日比对全都不中）。
    // 缓存里最近 7 天的条目都拿来比一次，命中最接近的那天就够定位。
    const dups = [];
    for (let i = 1; i <= 7; i++) {
      const d = dkAdd(ctx.today, -i);
      const e = await readEntry(env, d);
      if (e && e.hash && String(e.hash) === String(t.hash)) dups.push(d);
    }
    // 昨天没缓存时再回源比一次（源站不回头改昨天，结论落进 meta 复用，一天最多一次）
    const y = dkAdd(ctx.today, -1);
    if (dups.indexOf(y) < 0) {
      let yh = meta.yday === y && meta.yhash ? String(meta.yhash) : '';
      if (!yh) {
        const r = await hashOfDay(env, y, ctx);
        if (r.hash) { yh = r.hash; meta.yday = y; meta.yhash = r.hash; }
      }
      if (yh && yh === String(t.hash)) dups.push(y);
    }
    if (dups.length) {
      warn = '源站 ' + fmtDk(ctx.today) + ' 槽位的内容与 ' + dups.map(fmtDk).join('、')
        + ' 逐字节相同 —— 今天的卡还没上线，屏上会是旧日期；核对无误后用下方「按天覆盖」上传真图';
    } else if (t.bytes) {
      // 批次窗口外，自检是唯一每轮都去看源站"今天上线了没"的地方。只报不存的话，
      // 迟到上线的当天真卡要等下一批（最远 5 天）才进 KV，后台这段时间一直显示"无缓存"
      // （2026-11-05 实踩）。当场落盘：realDays/版本表同步更新，下一轮起读 KV 零请求。
      await env.DB.put(calKey(ctx.today), JSON.stringify({
        dk: Number(ctx.today), real: true, hash: String(t.hash),
        kind: t.kind || 'image/jpeg', size: t.bytes.length,
        b64: bytesToB64(t.bytes), up: nowSec
      }));
      meta.realDays = normDays((meta.realDays || []).concat([String(ctx.today)]));
      meta.hashes = normHashes(meta.hashes, ctx.today);
      meta.hashes[String(ctx.today)] = String(t.hash);
    }
  }
  meta.auditDay = ctx.today;
  meta.auditAt = nowSec;
  meta.auditHash = String(t.hash || '');
  meta.calWarn = warn;
  meta.warnDay = warn ? ctx.today : 0;
  await writeMeta(env, meta);
  return { warn: warn, day: meta.warnDay, at: nowSec };
}

// 给快照/后台读的检查结果：不自己算，只回来自 cron 的结论。
// fixed = 那天已经被人工覆盖过（覆盖不改告警原文，只让它显示"已纠正"）。
export async function calWarnOf(env, today) {
  const meta = await readMeta(env);
  const warn = (meta && meta.calWarn) || '';
  const day = (meta && Number(meta.warnDay)) || 0;
  const out = { warn: warn, day: day, at: (meta && Number(meta.auditAt)) || 0, fixed: false };
  if (day) {
    const e = await readEntry(env, day);
    out.fixed = !!(e && e.manual);
  }
  return out;
}

/** 人工覆盖某天：写 real:true 条目（prefetchCalendar 见 real 就跳过，不会被批次冲掉）。 */
export async function putCalOverride(env, dk, bytes, kind, note) {
  const day = Number(dk);
  const entry = {
    dk: day, real: true, hash: hashBytes(bytes), kind: kind || 'image/jpeg',
    size: bytes.length, b64: bytesToB64(bytes), up: Math.floor(Date.now() / 1000),
    manual: true, note: String(note || '后台人工覆盖')
  };
  await env.DB.put(calKey(day), JSON.stringify(entry));
  const meta = (await readMeta(env)) || {};
  meta.realDays = normDays((meta.realDays || []).concat([String(day)]));
  // 裁剪参照日固定是今天，不是被覆盖的那天：覆盖 20 天后时若以那天为中心，
  // 会把今天到 +6 的版本全挤出去，设备侧等于整周缓存文件名换轨、当天重下一遍
  meta.hashes = normHashes(meta.hashes, todayDk());
  meta.hashes[String(day)] = entry.hash;
  delete meta.auditDay; // 让下一轮 cron 重算自检：覆盖完立刻显示"已纠正"，而不是挂着旧告警
  await writeMeta(env, meta);
  return { dk: String(day), hash: entry.hash, size: entry.size };
}

/**
 * 撤销/清除某天那一格。删完立刻按源站重取这一天：不然预取到的真图也跟着没了，
 * 而下一次批次最远是 5 天后，这段时间设备对这天完全无图可取。
 * 重取只发 1 个请求，占位判定沿用同一套"和前一天逐字节相同"的口径。
 */
export async function delCalDay(env, dk, ctx) {
  const day = String(Number(dk));
  // 参照日取 ctx.today（没有就用真实今天）：撤销一个 31 天后的覆盖若以那天为中心裁剪，
  // 会把今天到 +6 的整窗版本挤出去，设备侧 ver 丢失 = 文件名换轨、当天重下一遍
  const refDay = Number(ctx && ctx.today) || todayDk();
  await env.DB.delete(calKey(day));
  const meta = await readMeta(env);
  if (meta) {
    meta.realDays = normDays((meta.realDays || []).filter(s => String(s) !== day));
    if (meta.hashes) {
      delete meta.hashes[day];
      meta.hashes = normHashes(meta.hashes, refDay);
    }
    // 告警跟着重算：下一轮 cron（≤10 分钟）就会把"已纠正/又缺卡"刷成源站现状
    delete meta.auditDay;
    await writeMeta(env, meta);
  }
  if (!ctx || !ctx.template) return { reprobe: 'skip' };
  const nowSec = Math.floor((ctx.nowMs || Date.now()) / 1000);
  const r = await fetchCal(calUrl(ctx, Number(day)), ctx.timeoutMs);
  if (!r.ok) return { reprobe: 'miss', err: r.err };
  const h = hashBytes(r.bytes);
  const y = String(dkAdd(Number(day), -1));
  const prevEntry = await readEntry(env, Number(y));
  const prevHash = prevEntry && prevEntry.hash ? String(prevEntry.hash)
    : String(((meta && meta.hashes) || {})[y] || '');
  const placeholder = prevHash !== '' && h === prevHash;
  await env.DB.put(calKey(Number(day)), JSON.stringify(placeholder
    ? { dk: Number(day), real: false, hash: h, up: nowSec }
    : {
      dk: Number(day), real: true, hash: h, kind: r.kind,
      size: r.bytes.length, b64: bytesToB64(r.bytes), up: nowSec
    }));
  const m2 = (await readMeta(env)) || {};
  m2.hashes = normHashes(m2.hashes, refDay);
  m2.hashes[day] = h;
  if (!placeholder) m2.realDays = normDays((m2.realDays || []).concat([day]));
  await writeMeta(env, m2);
  return { reprobe: placeholder ? 'placeholder' : 'real' };
}

// 给设备的缓存版本表：dayKey -> 内容指纹。屏上文件名带它，源站迟到补图或后台人工覆盖
// 都会让这一格变号，设备才会重新下载；不带它，旧文件会挡一整天。
// ref = 裁剪参照日（默认今天）；调用方按"这份快照是给哪一天算的"传，跨天读取才不会裁掉当天那格。
export async function calVers(env, ref) {
  const meta = await readMeta(env);
  return normHashes(meta && meta.hashes, Number(ref) || (meta && meta.auditDay) || todayDk());
}

// 东八区今天。这里不引 index.js 的 cnDateParts（避免循环依赖），纯 UTC 偏移算。
function todayDk() {
  const d = new Date(Date.now() + 8 * 3600000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// 清掉下一批的排期，让紧接着的一次预取不再被 nextBatch 挡住。
// nextBatch 太大有两种来路：正常排的 everyDays 间隔，或撞 404 前沿后排的 24h 重试。
// 源站按月整批放图，跨月那天的 24h 重试会正好错过放图，云端像"只缓到月初"卡一整天；
// 后台"强制补图"先调这个把排期挪到当下，再触发一轮 cron 就能立刻补整月。
// 不清 realDays / hashes：预取已存成真图的那天仍零请求，这里只是松开"再等一天"的闸门。
export async function forceNextBatch(env) {
  const meta = await readMeta(env);
  if (!meta) return { cleared: false, reason: 'no-meta' };
  const nowSec = Math.floor(Date.now() / 1000);
  const prev = Number(meta.nextBatch) || 0;
  meta.nextBatch = nowSec - 60;
  await writeMeta(env, meta);
  return { cleared: true, prev: prev };
}

// 给后台看一眼批次节奏（下一次真发请求的时间、上次是不是失败）；不敲上游。
export async function calMeta(env) {
  const meta = (await readMeta(env)) || {};
  return {
    nextBatch: Number(meta.nextBatch) || 0,
    lastRun: Number(meta.lastRun) || 0,
    failed: !!meta.failed,
    err: String(meta.err || ''),
    // frontier = 上一批里源站真放出来的最后一天（0 = 一张都没拿到）；
    // misses = 上一批里 404 的天数。合起来回答"是我没抓到，还是站点没放"。
    frontier: Number(meta.frontier) || 0,
    misses: Number(meta.misses) || 0,
    realDays: normDays(meta.realDays)
  };
}

// 后台用的按天状态清单（不含 b64，免得把 3MB 图拖进配置页）
export async function calDays(env, fromDk, days) {
  const out = [];
  const n = Math.max(1, Math.min(31, Number(days) || 10));
  for (let i = 0; i < n; i++) {
    const dk = dkAdd(Number(fromDk), i);
    const e = await readEntry(env, dk);
    out.push({
      dk: String(dk),
      state: !e ? 'none' : (e.manual ? 'manual' : (e.real ? 'real' : 'placeholder')),
      size: Number(e && e.size) || 0,
      hash: e && e.hash ? String(e.hash) : '',
      up: Number(e && e.up) || 0,
      note: e && e.note ? String(e.note) : ''
    });
  }
  return out;
}
