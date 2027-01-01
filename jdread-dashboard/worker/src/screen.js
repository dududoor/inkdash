// 组装 screen.json —— 设备端唯一的输入。
// 每条 band 都带绝对 rect + 渲染所需的全部数据；设备端不做业务判断，只画。

import { fnv1a, rngOf } from './seed.js';
import { CANVAS, HOT_SUB_W, computeLayout } from './layout.js';
import { solarTermsForYear, fixedHoliday, cnDateParts } from './solar.js';
import { lunarText as lunarTextOf, lunarFor } from './lunar.js';
import { dailyContent, WK, WK_FULL } from './content.js';
import { collectQuota, rotationOrder, renderTpl } from './quota.js';
import { qrMatrix } from './qr.js';
import { fetchText, parseFeed, mergeNews, fetchWeatherAny, probeCalendar, calendarUrl, fetchHolidayApi, fetchAirQuality, fetchHot, fitHot } from './collect.js';
import { fetchDouban } from './douban.js';

const TAG_RULES = [
  ['模型', /模型|GPT|Claude|Gemini|LLaMA|DeepSeek|Qwen|Mtok|token|上下文|推理/],
  // 影视放在"评测"之前：影评标题里常带"评分/榜"，先落在评测上就看不出它是片单了
  ['影视', /评论[:：]|影评|电视剧|网剧|剧集|电影|票房|导演|演员|综艺|收视|定档|首映|院线/],
  ['评测', /评测|基准|bench|榜|排行|评分|对比/],
  ['硬件', /芯片|硬件|屏幕|墨水屏|SoC|内存|显示|面板|电池|传感器/],
  ['发布', /发布|上线|推出|开源|新版|更新|支持|宣布/],
  ['安全', /漏洞|攻击|注入|隐私|泄露|钓鱼|安全|审计/],
  ['商业', /融资|收购|营收|市场|涨价|降价|订阅|免费/],
  ['研究', /论文|研究|学者|团队|提出|发现|方法/],
  ['AI', /AI|智能|算法|学习|Agent|代理/]
];

function classify(title) {
  for (const [tag, re] of TAG_RULES) if (re.test(title)) return tag;
  return '综合';
}

const MOON_NAMES = ['新月', '娥眉月', '上弦月', '盈凸月', '满月', '亏凸月', '下弦月', '残月'];
// 农历节日名（本地实算推出，不依赖外部接口）。除夕 = 明天是正月初一，所以多算一天。
function lunarFestivalName(parts, lunarForFn) {
  const l = lunarForFn(parts.y, parts.m, parts.d);
  if (!l || l.leap) return '';
  const tmr = new Date(Date.UTC(parts.y, parts.m - 1, parts.d) + 86400000);
  const n = lunarForFn(tmr.getUTCFullYear(), tmr.getUTCMonth() + 1, tmr.getUTCDate());
  if (n && n.month === 1 && n.day === 1 && !n.leap) return '除夕';
  if (l.month === 1) return l.day === 1 ? '春节' : l.day === 15 ? '元宵' : '';
  if (l.month === 2 && l.day === 2) return '龙抬头';
  if (l.month === 5 && l.day === 5) return '端午';
  if (l.month === 7) return l.day === 7 ? '七夕' : l.day === 15 ? '中元' : '';
  if (l.month === 8 && l.day === 15) return '中秋';
  if (l.month === 9 && l.day === 9) return '重阳';
  if (l.month === 12 && l.day === 8) return '腊八';
  return '';
}
function moon(nowMs) {
  const synodic = 29.530588853;
  const ref = Date.UTC(2000, 0, 6, 18, 14); // 2000-01-06 18:14 UTC 新月
  const days = (nowMs - ref) / 86400000;
  const phase = ((days % synodic) + synodic) % synodic / synodic;
  const illum = Math.round((1 - Math.cos(2 * Math.PI * phase)) / 2 * 100);
  return { name: MOON_NAMES[Math.floor(phase * 8 + 0.5) % 8], illum, phase };
}

function dayOfYear(parts) {
  const start = Date.UTC(parts.y, 0, 1);
  const now = Date.UTC(parts.y, parts.m - 1, parts.d);
  const total = ((Date.UTC(parts.y + 1, 0, 1) - start) / 86400000) | 0;
  return { doy: Math.round((now - start) / 86400000) + 1, total };
}

const DAY_MS = 86400000;
// 正月初一 = 农历 {month:1, day:1}；元宵 = 正月十五。只在 1~3 月找得到，超出这三个月就没意义。
function lunarDayInYear(y, month, day) {
  for (let m = 1; m <= 3; m++) {
    for (let d = 1; d <= 31; d++) {
      let l;
      try { l = lunarFor(y, m, d); } catch (e) { continue; }
      if (l && !l.leap && l.month === month && l.day === day) return { m, d };
    }
  }
  return null;
}
// 元旦之后到元宵当天，把「年度进度」换成「农历新年进度」；元宵过后自动回到公历年度进度。
// 进度条是元旦 0% → 元宵 100% 的一根连续条（不回零、不出负数），文字随所处阶段变：
// 节前「距春节 N 天」、当天「春节」、节后「正月初X · 第 N 天」。
function yearProgress(parts) {
  const yd = dayOfYear(parts);
  const yearLine = parts.y + ' 已过 ' + yd.doy + '/' + yd.total + ' 天';
  const base = { y: parts.y, mode: 'year', label: '年度进度', doy: yd.doy, total: yd.total,
    pct: +(yd.doy / yd.total * 100).toFixed(1), text: yearLine };
  if (parts.m < 1 || parts.m > 3) return base;
  const today = Date.UTC(parts.y, parts.m - 1, parts.d);
  const cny = lunarDayInYear(parts.y, 1, 1);
  const cap = lunarDayInYear(parts.y, 1, 15);
  if (!cny || !cap) return base;
  const jan1Ms = Date.UTC(parts.y, 0, 1);
  const cnyMs = Date.UTC(parts.y, cny.m - 1, cny.d);
  const capMs = Date.UTC(parts.y, cap.m - 1, cap.d);
  if (today > capMs) return base;
  const toCny = Math.round((cnyMs - today) / DAY_MS);
  const sinceCny = Math.round((today - cnyMs) / DAY_MS);
  let text;
  if (toCny > 0) {
    text = '距春节 ' + toCny + ' 天';
  } else {
    const l = lunarFor(parts.y, parts.m, parts.d);
    text = sinceCny === 0 ? '春节 · 正月初一' : '农历' + (l ? l.text : '') + ' · 第 ' + (sinceCny + 1) + ' 天';
  }
  return { y: parts.y, mode: 'lunar', label: '农历新年进度',
    pct: +(((today - jan1Ms) / (capMs - jan1Ms)) * 100).toFixed(1),
    toCny: toCny > 0 ? toCny : 0, sinceCny: sinceCny > 0 ? sinceCny : 0, text };
}

function countdownDays(dateStr, parts) {
  const t = Date.parse(dateStr + 'T00:00:00+08:00');
  if (isNaN(t)) return null;
  const today = Date.UTC(parts.y, parts.m - 1, parts.d);
  // 北京日期 D 的零点 = UTC 的 D-1 16:00，Math.round 正好归到 D 的纪元日；
  // 原来先减 8 小时再 round 会把整个索引前移一天（今天=消失、明天=显示0）
  const days = Math.round(t / 86400000) - today / 86400000;
  if (days < 0) return null; // 已过期的不占版面
  return days;
}

function termArray(map) {
  return Object.keys(map).map(k => ({ key: Number(k), name: map[k] })).sort((a, b) => a.key - b.key);
}

// 距下一个节气还有几天：一天算一次，跨年后自然接上下一年的表
function nextTerm(dk, parts, termsThisYear) {
  const all = termArray(termsThisYear).concat(termArray(solarTermsForYear(parts.y + 1)));
  const e = all.find(t => t.key > dk);
  if (!e) return null;
  const target = Date.UTC(+String(e.key).slice(0, 4), +String(e.key).slice(4, 6) - 1, +String(e.key).slice(6, 8));
  const today = Date.UTC(parts.y, parts.m - 1, parts.d);
  return { name: e.name, days: Math.round((target - today) / 86400000) };
}

// —— 倒计时兜底 ——
// 用户没留下任何"还没过"的倒数日时（为空、或填的全是已过去的日子），屏幕左列会整块空掉。
// 这里按本地能确定性推出的日子补 4 条，和用户自己填的格式一致（label+绝对日期），
// 到那天之前一直显示，而不是空一块。顺序：最近节气 → 元旦 → 春节 → 情人节 → 双十一，
// 去掉已过与重复的（如春节撞情人节就顺延），保证年年都有、永远补得满。
function toYmd(y, m, d) {
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}
function nextFixedYmd(parts, mm, dd) {
  const today = Date.UTC(parts.y, parts.m - 1, parts.d);
  const at = (y) => {
    const ymd = toYmd(y, mm, dd);
    const t = Date.parse(ymd + 'T00:00:00+08:00');
    return isNaN(t) ? null : { ymd, ms: t };
  };
  const a = at(parts.y);
  if (a && a.ms >= today) return a.ymd;
  const b = at(parts.y + 1);
  return b ? b.ymd : (a ? a.ymd : '');
}
function autoCountdowns(parts, dk, termsThisYear) {
  const out = [];
  const seen = new Set();
  const todayMs = Date.UTC(parts.y, parts.m - 1, parts.d);
  const push = (label, ymd) => {
    if (!ymd || seen.has(ymd)) return;
    const t = Date.parse(ymd + 'T00:00:00+08:00');
    if (isNaN(t) || t < todayMs) return;
    seen.add(ymd);
    out.push({ label, date: ymd, days: Math.round((t - todayMs) / 86400000) });
  };
  // 最近的节气：nextTerm 已跨年取过，但它只回天数，这里把天数还原成日期
  const nt = nextTerm(dk, parts, termsThisYear);
  if (nt) {
    const dt = new Date(todayMs + nt.days * 86400000);
    push(nt.name, toYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()));
  }
  push('元旦', nextFixedYmd(parts, 1, 1));
  // 春节：找今年或明年第一个还没到的正月初一
  for (let y = parts.y; y <= parts.y + 1; y++) {
    const l = lunarDayInYear(y, 1, 1);
    if (!l) continue;
    const ymd = toYmd(y, l.m, l.d);
    const t = Date.parse(ymd + 'T00:00:00+08:00');
    if (!isNaN(t) && t >= todayMs) { push('春节', ymd); break; }
  }
  push('情人节', nextFixedYmd(parts, 2, 14));
  push('双十一', nextFixedYmd(parts, 11, 11));
  out.sort((a, b) => a.days - b.days);
  return out.slice(0, 4);
}

// 用户自填的排最前（首行优先，保持用户顺序），不足 limit 条用系统推算的按临近顺序补满，按标签去重。
// 这样"用户设了自定义倒数日"仍首行显示，剩下的空位由系统补齐，不会空一块。
function mergeCountdowns(userList, autoList, limit) {
  const out = [];
  const seen = new Set();
  const addAll = (arr, byDays) => {
    let src = arr;
    if (byDays) src = arr.slice().sort((a, b) => a.days - b.days);
    for (const c of src) {
      if (out.length >= limit) break;
      if (seen.has(c.label)) continue;
      seen.add(c.label);
      out.push(c);
    }
  };
  addAll(userList, false);
  addAll(autoList, true);
  return out;
}

// 后台地址：优先用户手填，其次"最近一次拉到这份快照的那个 origin"。
// 设备连的是内网 dev 服务器还是 workers.dev，扫出来的码就跟着走，不用两处各配一遍。
function adminUrl(config, base) {
  if (config.qr.url) return config.qr.url;
  const origin = config.qr.publicBase || base || '';
  return origin ? String(origin).replace(/\/+$/, '') + '/admin' : '';
}

// 中栏那句提示要说人话：整分钟直接写分钟，否则写秒；0 是"不自动切"。
function lockMinutes(config) {
  const s = Math.max(0, Math.round(config.lock.idleSec || 0));
  if (!s) return '不自动切';
  return s % 60 === 0 ? (s / 60) + ' 分钟' : s + ' 秒';
}

// 每行压成 0/1 字符串：位图比逐个数字少一半字节，设备端 charAt 直接判断，
// KV 免费档单值 32KiB，屏上元素多起来时这点节省是实打实的。
function qrOf(url) {
  try {
    const q = qrMatrix(url, { level: 'M' });
    const rows = [];
    for (let y = 0; y < q.size; y++) {
      let s = '';
      for (let x = 0; x < q.size; x++) s += q.modules[y * q.size + x] ? '1' : '0';
      rows.push(s);
    }
    return { size: q.size, rows };
  } catch (e) {
    return null;
  }
}

export async function buildScreen(config, nowMs, prevSnapshot, base, qweather) {
  const parts = cnDateParts(nowMs);
  const dk = parts.key;
  const terms = solarTermsForYear(parts.y);
  const jieqi = terms[dk] || null;
  const fest = fixedHoliday(parts.md);

  let holiday = fest || '';
  // 农历走本地天文实算：确定性的，同一公历日永远同一结果，脏区 hash 才成立；
  // 挂了外部 holidayApi 反而会让"接口抖动"变成"农历跳一天"。API 只用来补节日名。
  const lunar = lunarTextOf(parts.y, parts.m, parts.d);
  const lunarDisp = lunar ? '农历' + lunar : '';
  // 农历节日名也从本地实算结果推：POEMS 里带 中秋/除夕/元宵… 标签的应景句此前只有
  // 外部 holidayApi 开着才可能命中，默认配置下整批节日诗是死数据。闰月过的节不算。
  if (!holiday) {
    const lf = lunarFestivalName(parts, lunarFor);
    if (lf) holiday = lf;
  }
  if (config.holidayApi) {
    try {
      const ymd = parts.y + '-' + String(parts.m).padStart(2, '0') + '-' + String(parts.d).padStart(2, '0');
      const h = await fetchHolidayApi(config.holidayApi, ymd);
      if (h && h.holidayName) holiday = h.holidayName;
    } catch (e) { /* 可选源，失败就只显示公历 */ }
  }

  // 豆瓣热评按天定版，理由和热榜一样：热评不是新闻，同一天内反复抓既没意义，
  // 又会被豆瓣限流（实测不带 Referer 直接 400，高频访问会掉片单）。
  // kept 要在 Promise.all 之前算：当天已有缓存时一个请求都不发。
  // 豆瓣开关/行数要参与"当天复用"的判断：白天关掉或改成 0 行，不能靠昨日快照里的
  // 缓存把热评一直钉到零点；rows=0 是合法值（=不要热评），不能被 ||4 吞回 4
  const dbOn = !!(config.douban && config.douban.on);
  const dbRowsRaw = config.douban && config.douban.rows != null ? Number(config.douban.rows) : NaN;
  const dbCap = dbOn ? Math.max(0, Math.min(6, isNaN(dbRowsRaw) ? 4 : dbRowsRaw)) : 0;
  const dbPrev = prevSnapshot && prevSnapshot.dayKey === dk && Array.isArray(prevSnapshot.douban)
    ? prevSnapshot.douban : [];
  // 抓一次就按 4 行拿（config.normalize 里 rows 的上限就是 4）：当天把 2 改成 4 不能等到
  // 明天才生效，而热评又只该一天打一次豆瓣。快照里记下"这次按几行抓过"，缓存够当前行数
  // 就直接复用、一个请求都不发；不够（调大行数、或旧快照没这个字段）才补抓一次。
  const DB_MAX_ROWS = 4;
  const dbWant = prevSnapshot && prevSnapshot.dayKey === dk ? Math.max(0, Number(prevSnapshot.doubanWant) || 0) : 0;
  const dbKept = dbCap > 0 && dbPrev.length && dbWant >= dbCap ? dbPrev : [];
  // 热榜同理：当天已定版就一个上游请求都不发（原来无条件 fetchHot，抓回来的又丢掉）
  const hotKept = prevSnapshot && prevSnapshot.dayKey === dk && Array.isArray(prevSnapshot.hot) && prevSnapshot.hot.length
    ? prevSnapshot.hot : [];

  const [wxRes, feedRes, quotaRes, airRes, hotRes, dbRes] = await Promise.all([
    fetchWeatherAny(config.location.lat, config.location.lon, qweather).then(w => Object.assign({ ok: true }, w)).catch(e => ({ err: String(e.message || e) })),
    Promise.allSettled(config.sources.map(async s => parseFeed(await fetchText(s.url, 6500), s.name))),
    collectQuota(config, nowMs),
    fetchAirQuality(config.location.lat, config.location.lon).catch(() => null),
    hotKept.length ? Promise.resolve([]) : fetchHot().catch(() => []),
    dbCap > 0 && !dbKept.length
      ? fetchDouban(Object.assign({}, config.douban, { rows: Math.max(DB_MAX_ROWS, dbCap) }), 6500)
        .catch(e => ({ items: [], error: String(e.message || e) }))
      : Promise.resolve(null)
  ]);
  // 热度点缀行按天定版：热榜十分钟就换一轮，跟着实时走会让新闻带天天变脏、墨水屏反复局刷。
  // 同一天只认第一次抓到的那份；这次全挂就沿用上一份，真没有才留空（空则标题行退回显示诊断文本）。
  const hot = hotKept.length ? hotKept : (Array.isArray(hotRes) ? hotRes : []);
  const hotText = fitHot(hot, HOT_SUB_W);
  const wxFresh = !!(wxRes && wxRes.ok);
  const wx = wxFresh ? wxRes : (prevSnapshot && prevSnapshot.weather) || null;
  const wxStale = !wxFresh;
  if (wx) {
    // 空气是独立上游：这次没拿到就沿用上一份，再没有就留空，绝不把天气一起拖没
    const prevAir = prevSnapshot && prevSnapshot.weather && prevSnapshot.weather.aqi != null ? prevSnapshot.weather : null;
    const air = airRes || prevAir;
    if (air) { wx.aqi = air.aqi; wx.aqiText = air.aqiText; wx.pm25 = air.pm25; }
  }
  // foot 的"今天"组必须按天定版：预报最高/最低/降水%一天里会改好几口，跟着实时走
  // 这个"当天恒定"带就会被反复判脏、白刷墨水屏。当天第一次成功的读数定到零点。
  let wxDaily = prevSnapshot && prevSnapshot.dayKey === dk && prevSnapshot.wxDaily ? prevSnapshot.wxDaily : null;
  if (!wxDaily && wxFresh && wx) wxDaily = { hi: wx.hi, lo: wx.lo, pop: wx.pop, sunrise: wx.sunrise, sunset: wx.sunset };
  const wxFoot = wxDaily || wx;

  const merged = mergeNews(feedRes, config.newsPerSource, config.newsCount + 12);
  const rssOk = feedRes.filter(r => r.status === 'fulfilled').length;
  const mapped = merged.map(n => ({
    tag: classify(n.title),
    // 不在服务端按字符数截标题：42 个英文字符才 ~300px，42 个汉字 ~1560px，
    // 一刀切会让英文行右边空一大截、中文行却顶到边框。截断交给设备端按 measureText 做。
    // 这里的上限只为防脏数据撑爆 KV（免费档单值 32KiB），实际远用不到。
    title: (n.title || '').slice(0, 200),
    sum: (n.summary || '').slice(0, 140),
    // 触屏点新闻行要能跳原文，链接必须跟着下来
    url: (n.link || '').slice(0, 200),
    src: n.source,
    ts: n.ts
  }));
  // 源全挂时退回上一份快照里的新闻（快照按 band 存，这里去 newslist 里捞）
  const prevNews = prevSnapshot && prevSnapshot.bands
    ? ((prevSnapshot.bands.find(b => b.type === 'newslist') || {}).items || []) : [];
  // 热评不参与时间排序：短评常常是几个月前写的，混进按 ts 倒序的新闻流里会直接沉底看不见。
  // 所以从可见区末尾让出 rows 行专门放它，被挤下去的新闻自然落到 fillers 当候补。
  // pinned 是给 layout 的信号：候补新闻会被接到 items 后面填满高度，不钉住的话
  // 热评就会夹在新闻中间，看着像是排序出了错。
  // 复用上也要按当前配置截断：rows 上限只在抓取时生效过一次，当天把 4 改成 1 的话
  // 不截这一步，热评仍按 4 行占位、挤掉新闻，设置要到明天才"生效"
  // 复用上限统一用上面按当日配置算好的 dbCap（0=白天关掉热评也立刻生效）；
  // 补抓失败就退回当天已有的那几条，别把热评整段丢掉
  const dbFetched = dbRes && Array.isArray(dbRes.items) ? dbRes.items : [];
  // 存整份（按抓取上限），屏上再按 dbCap 截：当天把行数改小再改大都不用重新抓
  const dbStore = dbKept.length ? dbKept : (dbFetched.length ? dbFetched : dbPrev);
  const dbAll = dbStore.slice(0, dbCap).map(x => Object.assign({}, x, { pinned: true }));
  // 只有真抓到新数据才更新"按几行抓过"；抓挂了保留旧值，下一轮还能再试（和冷启动一致）
  const dbWantOut = dbFetched.length ? Math.max(DB_MAX_ROWS, dbCap) : dbWant;
  const dbN = Math.min(dbAll.length, Math.max(0, config.newsCount - 1));
  const keepNews = Math.max(1, config.newsCount - dbN);
  const newsAll = dbN
    ? mapped.slice(0, keepNews).concat(dbAll.slice(0, dbN)).concat(mapped.slice(keepNews))
    : mapped;
  const newsBase = newsAll.length >= 3 ? newsAll : prevNews;

  const rot = rotationOrder(quotaRes.rows, config, nowMs);
  const content = dailyContent(dk, jieqi, holiday, config.poem.picks);
  const yd = dayOfYear(parts);
  // 月相锚到当天正午（北京时间），一天之内恒定，避免每次同步都把天文组刷脏
  const mn = moon(Date.UTC(parts.y, parts.m - 1, parts.d, 4, 0));
  const nt = nextTerm(dk, parts, terms);

  const calUrl = renderTpl(config.lock.calendarTmpl || calendarUrl(parts.y, parts.md), {
    year: String(parts.y), mmdd: String(parts.md), date: String(dk)
  });
  // 成功的探测结果同一天直接复用（图一天不变，够用到零点）；
  // 失败的不能锁死全天，但也不能每轮 rebuild 都去敲门——按 5→10→20→40→60 分钟封顶退避，
  // 免得被单向历站点当成攻击拉黑我们这台唯一的取图源。
  let cal = prevSnapshot && prevSnapshot.calendar && prevSnapshot.calendar.dayKey === dk
    ? prevSnapshot.calendar : null;
  const nowSec = Math.floor(nowMs / 1000);
  const calDue = !cal || (!cal.ok && nowSec >= (cal.nextTry || 0));
  if (config.lock.probe && calDue) {
    const r = await probeCalendar(calUrl);
    const fails = r.ok ? 0 : (cal && !cal.ok ? (cal.fails || 0) + 1 : 1);
    cal = Object.assign({ dayKey: dk }, r, {
      fails,
      nextTry: r.ok ? 0 : nowSec + Math.min(3600, 300 * Math.pow(2, Math.min(4, fails - 1)))
    });
  }
  if (!cal) cal = { dayKey: dk, url: calUrl, ok: false, status: 0, bytes: 0, skipped: true };

  // 实时天气只进 header（它本来就是"时间+天气"带），foot 只放当天极值。
  // 否则每次同步有两条带同时变脏，墨水屏白刷。
  const wxView = wx ? {
    text: wx.text, temp: wx.temp, feels: wx.feels, humidity: wx.humidity, wind: wx.wind,
    hi: wx.hi, lo: wx.lo, aqi: wx.aqi, aqiText: wx.aqiText, pm25: wx.pm25,
    sunrise: wx.sunrise, sunset: wx.sunset, stale: wxStale, provider: wx.provider || ''
  } : { text: '—', temp: null, stale: true };

  const bands = config.bands.map(id => {
    switch (id) {
      case 'header': return {
        id, type: 'header',
        // mock 的 .date 就是"2026年10月17日"，别让设备端再去 replace 分隔符
        date: parts.y + '年' + parts.m + '月' + parts.d + '日',
        weekday: WK_FULL[parts.wk], lunar: lunarDisp,
        jieqi: jieqi || '', festival: holiday || '', place: config.location.name, wx: wxView
      };
      // 池子空了（服务被全关或全删）不再留空带、也不隐藏：补 3 条示意板块顶上，
      // 让「版面开关」成为唯一的可见开关——开=一定看得到（没配就给样品），关=一定看不到。
      case 'quota': {
        let pool = rot.pool;
        let visible = rot.visible;
        if (!pool.length) {
          const rnd = rngOf('demo-pool-' + dk);
          pool = ['示意 A', '示意 B', '示意 C'].map((name, i) => {
            const total = 100 + Math.round(rnd() * 9) * 100;
            const used = Math.round(total * (0.05 + rnd() * 0.9));
            const left = Math.max(0, total - used);
            return { id: 'demo' + i, name, unit: 'Cr', used, total, left,
              pct: total > 0 ? Math.round(left / total * 100) : 0, resetAt: '每月1日', err: '', stale: false };
          });
          visible = Math.min(3, pool.length);
        }
        return {
          id, type: 'flapboard',
          // 设备端按绝对时间槽自己翻，服务端不参与；但 used/pct 是每轮实采的，
          // 数值变了这一带就该脏 —— 额度板的存在意义就是让它变
          rotate: { visible, everyMin: rot.everyMin },
          rows: pool.map(r => ({
            id: r.id, name: r.name, unit: r.unit, used: r.used, total: r.total, left: r.left, pct: r.pct,
            resetAt: r.resetAt, low: r.pct <= 15, err: r.err || '', stale: !!r.stale
          }))
        };
      }
      case 'news': return {
        id, type: 'newslist', flex: 1,
        // items 是"至少这么多"，fillers 是版面有余时自动补进来的候补
        items: newsBase.length ? newsBase.slice(0, config.newsCount)
          : [{ tag: '—', title: '新闻源全部不可用，等待下一次同步', src: '', ts: 0 }],
        fillers: newsBase.slice(config.newsCount, config.newsCount + 12),
        // 三家热榜各取一条拼成一行，画在"今日热点"标题行右侧：不占正文行高，也不跟新闻抢条数
        hotText: hotText
      };
      case 'poem': return {
        id, type: 'poem',
        line1: content.poem.line1, line2: content.poem.line2, cite: content.poem.cite,
        // 设备端"点一下换一句"在这一份里循环，索引是本地状态，不进 hash
        poems: content.poems,
        quote: content.quote, almanac: content.almanac,
        jieqi: jieqi || '', festival: holiday || '',
        seal: (jieqi || holiday || '静观').slice(0, 2)
      };
      case 'mid': {
        const backUrl = adminUrl(config, base);
        const code = config.qr.on && backUrl ? qrOf(backUrl) : null;
        const userCds = config.countdowns
          .map(c => ({ label: c.label, days: countdownDays(c.date, parts) }))
          .filter(c => c.days !== null && c.days >= 0);
        return {
          id, type: 'mid',
          // 自填的排最前（首行优先），不足 4 条就用系统推算的补满，绝不空着
          countdowns: mergeCountdowns(userCds, autoCountdowns(parts, dk, terms), 4),
          year: yearProgress(parts),
          // 只发项目定义；勾没勾是设备本地的事，服务端一概不知道，也就不会把这一带刷脏
          habits: config.habits,
          qr: code ? { label: config.qr.label || '配置后台', url: backUrl, size: code.size, rows: code.rows } : null
        };
      }
      case 'foot': return {
        id, type: 'lights',
        // 同步时刻单独放一个字段（不进 hash），组内内容全部做成"当天恒定"，
        // 这样 foot 只在真的有事时才变脏。所以这里只放配置数（恒定），
        // 实时的"几源在线"在底部状态条，本来每轮都在变、也不属于这一带。
        at: String(parts.hh).padStart(2, '0') + ':' + String(parts.mi).padStart(2, '0'),
        groups: [
          { title: '同步', lines: ['源 ' + config.sources.length + ' 个',
            '刷新 ' + config.refresh.mode,
            // 真实服务数 + 屏上几行；一个都没配时额度板显示 3 条示意，别写"未启用"（自相矛盾）
            rot.pool.length ? '额度 ' + rot.pool.length + ' 个 / 屏上 ' + rot.visible : '额度 示意 3'] },
          { title: '今天', lines: wxFoot ? ['最高 ' + (wxFoot.hi == null ? '—' : wxFoot.hi) + '° 最低 ' + (wxFoot.lo == null ? '—' : wxFoot.lo) + '°',
            // 不写 provider：降级换源会让"当天恒定"的 foot 无端变脏，源的实时状态在底部状态条有。
            // 取 wxFoot（当天锁定的极值）而不是 wx：wx 是每轮实采的，写它会foot 也每轮变脏
            '降水 ' + (wxFoot.pop == null ? '—' : wxFoot.pop) + '%',
            '日出 ' + (wxFoot.sunrise || '—') + ' 日落 ' + (wxFoot.sunset || '—')] : ['天气源全部不可用'] },
          { title: '天文', lines: ['月相 ' + mn.name + ' ' + mn.illum + '%', '今年第 ' + yd.doy + ' 天 / ' + yd.total, nt ? '距' + nt.name + ' ' + nt.days + ' 天' : '农历 ' + (lunar || '—')] },
          { title: '熄屏', lines: [config.lock.idleSec > 0 ? '无操作 ' + lockMinutes(config) + '→单向历' : '单向历不自动切', cal.ok ? '今日图可用' : '今日图缺失→彩蛋', standbyFootLine(config._device)] }
        ]
      };
      default: return null;
    }
  }).filter(Boolean);

  const laid = computeLayout(bands, { footExtra: 0 });
  laid.forEach(b => { b.hash = bandHash(b); });

  const screen = {
    v: 1,
    canvas: CANVAS,
    generatedAt: Math.floor(nowMs / 1000),
    dayKey: dk,
    ttlSec: Math.max(30, config.refresh.pollSec * 3),
    refresh: Object.assign({}, config.refresh, { sourcesOk: rssOk }),
    meta: {
      weekday: WK[parts.wk], jieqi: jieqi || '', festival: holiday || '',
      lunar: lunarDisp, place: config.location.name, staleWeather: wxStale
    },
    weather: wx,
    // foot"今天"组用的当日锁定值：跨轮复用，避免预报改口把 foot 反复刷脏
    wxDaily: wxDaily,
    // 当天第一次成功抓到的热榜原文，供下一轮沿用（屏上不直接读它，读 band.hotText）
    hot: hot,
    // 同上：当天第一份豆瓣热评存这儿（dbAll 已经包含了沿用逻辑），一天只打一次豆瓣。
    // doubanWant 记的是"这一天已经按几行抓过"，行数调大时据此决定要不要补抓
    douban: dbStore,
    doubanWant: dbWantOut,
    calendar: cal,
    // 云端接入开关只从本机快照下发：设备据此决定要不要另外拉一份云上的 bands。
    // 故意不进 contentHash —— 开关本身不该让屏刷新。
    cloud: {
      on: !!(config.cloud && config.cloud.on),
      url: String((config.cloud && config.cloud.url) || '')
    },
    bands: laid,
    lock: {
      // 设备端只保证够得着 worker，公网未必，所以默认让它走 /card.jpg 代理取今天的单向历
      url: config.lock.viaProxy ? '/card.jpg' : calUrl,
      origin: calUrl,
      idleSec: Math.max(0, Math.round(config.lock.idleSec || 0)),
      ok: !!cal.ok, status: cal.status, bytes: cal.bytes,
      // skipped=true 表示这次没去验（预览走这条路），设备端应当照常尝试取图
      skipped: !!cal.skipped,
      eggAfterFails: config.lock.eggAfterFails,
      eggSlot: fnv1a('egg-' + dk) % 6,
      // 设备端出图的抖动档（单向历页 + 设备本地熄屏图共用这一档）：只影响下一次
      // 画图，不该让信息屏重画一帧，所以故意不进 contentHash。
      dither: ditherMode(config.lock.dither),
      // 预取缓存里"已上线真图"的日期清单：设备据此提前把未来几天的单向历落到本地盘，
      // 那天真到时直接读盘、不再敲上游。故意不进 contentHash —— 攒图不该把整屏判脏。
      // warn/warnDay/fixed 是源站自检结论（源站把昨天的图复制进今天的槽位），设备不读，
      // 只给配置页显示一行提醒。
      cal: calInfo(config._calDays, config._calWarn, config._calVers, dk)
    },
    contentHash: ''
  };
  screen.contentHash = hashContent(screen);
  return screen;
}

// 脏区判定的根：设备端逐 band 比对 hash，只刷变化的那条；
// contentHash 只是所有 band hash 的摘要，用来一次判定"要不要动"。
export function hashContent(screen) {
  const lockKey = { url: screen.lock.url, ok: screen.lock.ok, eggAfterFails: screen.lock.eggAfterFails, eggSlot: screen.lock.eggSlot };
  return fnv1a(screen.bands.map(b => b.id + ':' + b.hash).join('|') + '|' + JSON.stringify(lockKey) + '|' + screen.dayKey).toString(16);
}

// 图片类接口只剩单向历按天覆盖了（熄屏/关机/开机图全部搬到设备本地页管理）。
// 仍然只"打补丁"式刷快照：全量 rebuild 要现抓所有外部源，网络一抖 handler 就挂死、
// 快照停在旧 ver（2026-10-18 用户实测踩到）。这里只改 lock.cal + foot"熄屏"组的张数，
// 毫秒级完成；正文内容留给下一次 cron。
export function patchImageLocks(screen, device, cal) {
  if (!screen || !screen.lock) return screen;
  screen.lock.dither = ditherMode(screen.lock.dither);
  // 单向历按天覆盖/自检结论也走补丁：人工纠正要当天就落到设备清单，不能等下一次 cron
  if (cal) screen.lock.cal = calInfo(cal.days, cal.warn, cal.vers, screen.dayKey);
  (screen.bands || []).forEach(b => {
    if (b.type !== 'lights') return;
    // 兼容旧快照里还叫"锁屏"的分组，改档后顺手改名
    const g = (b.groups || []).find(x => x.title === '熄屏' || x.title === '锁屏');
    if (!g || !g.lines || !g.lines.length) return;
    const line = standbyFootLine(device);
    let dirty = false;
    if (g.title !== '熄屏') { g.title = '熄屏'; dirty = true; }
    if (g.lines[g.lines.length - 1] !== line) {
      g.lines[g.lines.length - 1] = line;
      dirty = true;
    }
    if (dirty) {
      b.hash = bandHash(b);
    }
  });
  screen.contentHash = hashContent(screen);
  return screen;
}

// 熄屏图完全在设备本地：后端只有一个来源——设备每轮 poll 报上来的本机张数（ln）。
// 没报过就不猜数字，写一行"在设备页管理"，免得屏脚挂一个凭空的 0 张。
function standbyFootLine(device) {
  const n = device && device.n != null ? Math.max(0, Math.min(999, Number(device.n) || 0)) : -1;
  if (n < 0) return '灭屏图在设备页管理';
  return '本机管理 ' + n + ' 张 · 灭屏轮播';
}

// 单向历的按天信息：清单 + 内容版本 + 源站自检结论。形状在这里定死，
// 免得 config._calDays / config._calWarn 缺字段时把 undefined 漏进 screen.json。
// ver/vers 是设备端缓存的失效依据（同熄屏推送图的 ver 一个道理，也不进 contentHash）：
// 源站迟到补图、后台人工覆盖都会让这一格变号，设备才会重新下载那张。
function calInfo(days, warn, vers, today) {
  const w = warn && typeof warn === 'object' ? warn : {};
  const v = vers && typeof vers === 'object' ? vers : {};
  const out = {
    days: Array.isArray(days) ? days.map(String) : [],
    url: '/card.jpg?d=',
    ver: String(v[String(today)] || ''),
    vers: v,
    warn: String(w.warn || ''),
    warnDay: Number(w.day) || 0,
    warnAt: Number(w.at) || 0,
    fixed: !!w.fixed
  };
  return out;
}

// 设备认得的全部抖动档；脏值落回 fs，与 config.normalize 同口径。
function ditherMode(raw) {
  return ['fs', 'atkinson', 'off'].indexOf(raw) >= 0 ? raw : 'fs';
}

function bandHash(b) {
  return fnv1a(JSON.stringify({ type: b.type, rect: b.rect, d: stripTime(b) })).toString(16);
}

// 每次轮询都会变的字段不能进 hash，否则脏区判定形同虚设、每次都整屏刷
function stripTime(b) {
  const c = JSON.parse(JSON.stringify(b));
  delete c.hash;
  delete c.at;
  delete c.generatedAt;
  return c;
}
