// 抓外部数据：RSS / 天气 / 单向历 / 可选节假日接口。
// 原则：任何一个源挂了都不能让 screen.json 出不来，全部 allSettled + 降级。

import { fnv1a } from './seed.js';

const UA = 'JDReadScreen/1.0 (+cloudflare worker)';

function decodeEntities(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block, name) {
  const m = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? decodeEntities(m[1]) : '';
}

// 栏目号清洗。源站习惯在标题前面挂栏目名 ——「科技爱好者周刊（第 415 期）：」「早报｜」
// 「本周看什么 |」，屏上一行就这么宽，栏目号吃掉的字就是少掉的正文。
// 规则刻意保守：竖线两侧几乎只用来隔栏目，所以 1–10 字的头部直接剥；冒号形态必须
// 命中下面这张栏目词表才动手，否则「注意：」「一面专注体验，一面表达个性：」这种
// 正经标题会被拦腰砍。尾部同样只剥活动后缀（QCon/大会/峰会…），豆瓣的「(评论: 嫁金钗)」要留着。
const COLUMN_WORDS = '(早报|晚报|日报|周报|周刊|月刊|双周报|快讯|速览|速递|综述|盘点|复盘|测评|试用|专访|人物|深度|观察|解读|观点|评论|专栏|播客|直播|预告|活动|报名|会议|发布会|一线|现场|独家|图说|笔记|书评|影评|手记|号外|头条|要闻|研究|报告|看什么|怎么看)';
const EVENT_TAIL = /[|｜\-—]\s*(QCon|ArchSummit|AICon|DTCC|SACC|FCon|GMIC|Web[ -]?Summit|开发者大会|云栖大会|大会|峰会|沙龙|直播|预约|报名)[^|｜]{0,20}$/i;

export function cleanTitle(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t
    .replace(/^【[^】]{1,14}】\s*[：:|｜\-—]?\s*/, '')
    .replace(/^\[[^\]]{1,14}\]\s*[：:|｜\-—]?\s*/, '')
    .replace(/^.{2,14}[（(](?:第\s*)?[\d一二三四五六七八九十百]+\s*[期辑届卷册][）)]\s*[：:|｜\-—]?\s*/, '')
    .replace(/^[\s]*No\.?\s*\d+\s*[：:|｜\-—]\s*/i, '')
    .replace(/^第\s*[\d一二三四五六七八九十百]+\s*[期辑届]\s*[：:|｜\-—]?\s*/, '')
    .replace(/^.{1,10}\s*[|｜]{1,2}\s*/, '')
    .replace(new RegExp('^.{2,8}[：:]\\s*(?=[^\\s])'), (m) => (new RegExp(COLUMN_WORDS).test(m) ? '' : m))
    .replace(EVENT_TAIL, '')
    .trim();
  // 剥完只剩标点或太短，说明规则碰上了不该碰的标题 —— 原样退回
  return t.replace(/^[：:|｜\-—\s]+/, '').trim().length >= 4 ? t : String(s || '').trim();
}

// RSS 的 description 里常嵌 HTML，甚至再套一层实体转义，解一次往往还不够
function stripTags(s) {
  let x = s || '';
  for (let i = 0; i < 2 && /<[^>]+>/.test(x); i++) x = x.replace(/<[^>]+>/g, ' ');
  return x.replace(/\s+/g, ' ').trim();
}

// 同时吃 RSS2.0 <item> 和 Atom <entry>
export function parseFeed(xml, sourceName) {
  const blocks = [];
  const re = /<(item|entry)[\s>][\s\S]*?<\/\1>/gi;
  let m;
  while ((m = re.exec(xml)) && blocks.length < 40) blocks.push(m[0]);
  return blocks.map(b => {
    let link = tag(b, 'link');
    if (!link) {
      const h = b.match(/<link[^>]*href="([^"]+)"/i);
      if (h) link = decodeEntities(h[1]);
    }
    const date = tag(b, 'pubDate') || tag(b, 'updated') || tag(b, 'published') || tag(b, 'dc:date');
    // 摘要先粗清一下 HTML 再交给上层；设备端按剩余行数字宽度截
    const rawSum = stripTags(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content:encoded'));
    return {
      title: cleanTitle(tag(b, 'title')),
      summary: rawSum,
      link,
      ts: date ? Date.parse(date) || 0 : 0,
      source: sourceName
    };
  }).filter(x => x.title);
}

export async function fetchText(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 6000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8' }, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

const NOISE = /(广告|招聘|开奖|直播预告|小编|下载客户端)/;

// 多源合并：按时间倒序，同标题去重，每源限量，总数截断
export function mergeNews(results, perSource, total) {
  const all = [];
  results.forEach(r => { if (r.status === 'fulfilled') all.push(...r.value); });
  all.sort((a, b) => b.ts - a.ts);
  const seen = new Set(), used = {}, out = [];
  for (const it of all) {
    if (it.title.length < 6 || NOISE.test(it.title)) continue;
    const key = it.title.replace(/[\s\p{P}]/gu, '').slice(0, 24);
    if (seen.has(key)) continue;
    const s = it.source || 'src';
    used[s] = used[s] || 0;
    if (used[s] >= (perSource || 3)) continue;
    seen.add(key);
    used[s]++;
    out.push(it);
    if (out.length >= (total || 12)) break;
  }
  return out;
}

const WMO = {
  0: '晴', 1: '晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨', 56: '冻雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '米雪', 80: '阵雨', 81: '阵雨', 82: '强阵雨',
  85: '阵雪', 86: '阵雪', 95: '雷暴', 96: '雷暴', 99: '雷暴'
};

// Open-Meteo：免 key、免注册
// 天气字段全走这里：上游缺某个 current/daily 值时 Number() 出 NaN，
// 一路原样下发屏上就是 "NaN℃"；这里统一把非数折成 null，设备端自会画 "--"
function num(v) {
  const n = Number(v);
  return isFinite(n) ? Math.round(n) : null;
}

export async function fetchWeather(lat, lon) {
  const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,weather_code' +
    '&timezone=Asia%2FShanghai&forecast_days=1';
  const j = JSON.parse(await fetchText(u, 6000));
  const c = j.current || {};
  // Open-Meteo 的 daily 是"字段名 -> 按天数组"，不是对象数组，forecast_days=1 也要取 [0]
  const dl = j.daily || {};
  const first = k => (Array.isArray(dl[k]) ? dl[k][0] : dl[k]);
  const hi = first('temperature_2m_max'), lo = first('temperature_2m_min');
  const pop = first('precipitation_probability_max');
  const dayCode = first('weather_code');
  const nowText = WMO[c.weather_code] || '—';
  const dayText = WMO[dayCode] || '';
  return {
    temp: num(c.temperature_2m),
    feels: num(c.apparent_temperature),
    humidity: num(c.relative_humidity_2m),
    wind: num(c.wind_speed_10m),
    code: c.weather_code,
    // mock 那句"多云转晴"是"现在 → 今天主导"两段，两段一样就别硬凑个"转"字
    text: dayText && dayText !== nowText ? nowText + '转' + dayText : nowText,
    hi: num(hi),
    lo: num(lo),
    pop: num(pop),
    sunrise: first('sunrise') ? String(first('sunrise')).slice(11, 16) : '',
    sunset: first('sunset') ? String(first('sunset')).slice(11, 16) : '',
    provider: 'open-meteo'
  };
}

// 备用：wttr.in 的 j1 格式，同样免 key
// wttr 的天气描述是 [{value:'Overcast'}] 这种数组，直接塞进 text 会把整个数组下发到设备
function wttrText(c) {
  const pick = v => {
    if (!v) return '';
    if (Array.isArray(v)) return pick(v[0]);
    if (typeof v === 'object') return pick(v.value);
    return String(v).trim();
  };
  return cnWeather(pick(c.lang_zh) || pick(c.weatherDesc) || '');
}

// 屏上不能出现 "Thundery outbreaks possible" 这种整句英文：这是设备唯一的中文兜底。
// 先查整句表，查不到就按关键词归并，最后还归并不了就把原文留着（至少不骗人）。
const WTTR_CN = {
  sunny: '晴', clear: '晴', 'partly cloudy': '多云', cloudy: '阴', overcast: '阴',
  mist: '雾', fog: '雾', 'freezing fog': '雾凇', haze: '霾',
  'light rain': '小雨', 'light rain shower': '阵雨', 'patchy light rain': '小雨',
  'patchy rain possible': '小雨', 'patchy rain nearby': '小雨',
  'moderate rain': '中雨', 'moderate rain at places': '中雨', 'heavy rain': '大雨',
  'heavy rain at times': '大雨', 'torrential rain shower': '暴雨',
  'patchy light drizzle': '毛毛雨', 'light drizzle': '毛毛雨', 'freezing drizzle': '冻雨',
  'light snow': '小雪', 'patchy snow possible': '小雪', 'light snow shower': '阵雪',
  'moderate snow': '中雪', 'heavy snow': '大雪', blizzard: '暴雪', 'ice pellets': '冰雹',
  'thundery outbreaks possible': '雷阵雨', 'patchy light rain with thunder': '雷阵雨',
  'moderate or heavy rain with thunder': '雷阵雨'
};
function cnWeather(raw) {
  if (!raw) return '—';
  if (/[一-龥]/.test(raw)) return raw; // wttr 带了 lang_zh 就直接用，别多此一举翻译
  const key = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  if (WTTR_CN[key]) return WTTR_CN[key];
  if (/thunder/.test(key)) return '雷阵雨';
  if (/snow|sleet|blizzard/.test(key)) return '雪';
  if (/drizzle|shower/.test(key)) return '阵雨';
  if (/rain/.test(key)) return '雨';
  if (/fog|mist|haze/.test(key)) return '雾';
  if (/cloud/.test(key)) return '多云';
  if (/sunny|clear/.test(key)) return '晴';
  return raw;
}

// wttr 给的是 "05:22 PM"，直接截前五位会变成 05:22 凌晨
function wttrClock(s) {
  const m = /^(\d{1,2}):(\d{2})\s*([AP])M$/i.exec(String(s || '').trim());
  if (!m) return '';
  let h = Number(m[1]) % 12;
  if (/p/i.test(m[3])) h += 12;
  return String(h).padStart(2, '0') + ':' + m[2];
}

export async function fetchWeatherWttr(lat, lon) {
  const u = 'https://wttr.in/' + lat + ',' + lon + '?format=j1';
  const j = JSON.parse(await fetchText(u, 6000));
  const c = (j.current_condition || [{}])[0], a = (j.nearest_area || [{}])[0];
  const d = (j.weather || [{}])[0];
  // j1 的 astronomy 是数组不是对象，直接取属性会让日出日落永远为空
  const astr = (Array.isArray(d.astronomy) ? d.astronomy[0] : d.astronomy) || {};
  return {
    temp: num(c.temp_C),
    feels: num(c.FeelsLikeC),
    humidity: num(c.humidity),
    wind: num(c.windspeedKmph),
    code: null,
    text: wttrText(c),
    hi: num(d.maxtempC),
    lo: num(d.mintempC),
    pop: d.hourly && d.hourly[4] ? num(d.hourly[4].chanceofrain) : null,
    sunrise: wttrClock(astr.sunrise),
    sunset: wttrClock(astr.sunset),
    provider: 'wttr.in',
    place: (a.areaName && a.areaName[0] && a.areaName[0].value) || ''
  };
}

// ---------------------------------------------------------------- 和风天气
// 与 Redmi 音箱项目同一套凭证（控制台里那四样：凭据 ID、用户 ID、项目 ID、专属 Host），
// 私钥只从运行环境读，绝不进仓库/APK —— 所以这四样 + 私钥必须配成 EdgeOne 的环境变量。
//
// 用的是 v7 那组接口（/v7/weather/now、/v7/weather/3d）：账号里的订阅只覆盖 v7，
// 新版 /weather/v1 在这台专属 Host 上直接 404（2026-10-31 实测）。v7 的 location 顺序
// 是「经度,纬度」，和 v1 的路径参数正好反过来，写反了会落到隔壁城市还一脸正常。
//
// 额度：只在 cron 重建快照时取一次，两请求 / 10 分钟 = 288 次/天，免费档 1000 次/天够用。
// 任何一项没配或取数失败都直接抛，交给下面 fetchWeatherAny 走免费源兜底。

// 环境变量 → provider 配置。缺任何一项就返回 null（不报错：没配就说明不打算用）。
export function qweatherConfig(env) {
  if (!env) return null;
  const host = String(env.QWEATHER_HOST || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const kid = String(env.QWEATHER_KID || '').trim();
  const uid = String(env.QWEATHER_UID || '').trim();
  const sub = String(env.QWEATHER_SUB || '').trim();
  let pem = String(env.QWEATHER_KEY || '').trim();
  // 云端环境变量面板对多行文本不友好：允许把整份 PEM 文件 base64 后塞进 QWEATHER_KEY_B64，
  // 另一种写法是被转义成字面量 \n 的 QWEATHER_KEY，两种都还原成真 PEM。
  if (!pem && env.QWEATHER_KEY_B64) {
    try { pem = atob(String(env.QWEATHER_KEY_B64).replace(/\s+/g, '')); } catch (e) { pem = ''; }
  }
  pem = pem.replace(/\\n/g, '\n');
  // 控制台的长值一粘就跳行/被当成新变量，所以再给一种压成一行的写法：
  // QWEATHER_KEY_DER = PKCS#8 DER 的 base64url（64 字符），或裸 32 字节种子的 base64url（43 字符）。
  let der = null;
  if (!pem && env.QWEATHER_KEY_DER) {
    try { der = derFromCompact(env.QWEATHER_KEY_DER); } catch (e) { der = null; }
  }
  if (!host || !kid || !uid || !sub || (!pem && !der)) return null;
  return { host, kid, uid, sub, pem, der };
}

function derFromCompact(s) {
  let b = String(s || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  while (b.length % 4) b += '=';
  const bin = atob(b);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (out.length !== 32) return out;
  // Ed25519 裸种子补成 PKCS#8：302e020100300506032b657004220420 || seed
  const head = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
  const pk = new Uint8Array(head.length + 32);
  pk.set(head, 0);
  pk.set(out, head.length);
  return pk;
}

function pemToDer(pem) {
  const m = String(pem).match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
  const body = (m ? m[1] : String(pem)).replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// JWT 与私钥按"凭证指纹"缓存：15 分钟有效，模块还活着就复用，省掉每轮都做一次非对称签名。
const qwCache = new Map();
async function qweatherJwt(qw) {
  const keyId = [qw.host, qw.kid, qw.uid, qw.sub].join('|');
  const now = Math.floor(Date.now() / 1000);
  const hit = qwCache.get(keyId);
  if (hit && hit.exp - now > 60) return hit.token;
  const head = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: qw.kid })));
  const body = b64url(new TextEncoder().encode(JSON.stringify({ iss: qw.uid, sub: qw.sub, iat: now, exp: now + 900 })));
  const key = hit && hit.key ? hit.key
    : await crypto.subtle.importKey('pkcs8', qw.der || pemToDer(qw.pem), { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(head + '.' + body)));
  const token = head + '.' + body + '.' + b64url(sig);
  qwCache.set(keyId, { token, exp: now + 900, key });
  return token;
}

async function qweatherGet(qw, path, ms) {
  const token = await qweatherJwt(qw);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 6000);
  try {
    const r = await fetch('https://' + qw.host + path, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: ctl.signal
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    // 业务错误也可能是 200 带 code（401/403/404 都在这里），只报 code，绝不回显请求内容
    const code = String((j && j.code) || '200');
    if (code !== '200' && code !== 'ok' && code !== '') throw new Error('qweather code=' + code);
    return j;
  } finally {
    clearTimeout(t);
  }
}

// 和风的实况偶发自相矛盾：2026-11-04 苏州网格连着几天报"雾"，同一条响应里
// vis=8km、precip=2.1mm/h，日预报和逐小时全是中雨/小雨 —— 真实雾的能见度必定 <1km。
// 这种观测一旦下发，屏上就会整天挂"雾"。只拦雾：霾本来就可以有几公里能见度，不能误伤。
function nowPlausible(now) {
  const text = String(now.text || '');
  if (!/雾(?!凇)/.test(text)) return true;
  const v = Number(now.vis);
  if (!isFinite(v)) return true; // 没给能见度就无法判伪
  const km = v > 100 ? v / 1000 : v; // 文档单位是公里，个别账号给米
  return km < 2;
}

export async function fetchWeatherQWeather(lat, lon, qw, ms) {
  // v7 是「经度在前」，且最多两位小数；与新版 v1 的路径参数顺序相反
  const loc = Number(lon).toFixed(2) + ',' + Number(lat).toFixed(2);
  const [nowJ, dayJ] = await Promise.all([
    qweatherGet(qw, '/v7/weather/now?location=' + loc, ms),
    qweatherGet(qw, '/v7/weather/3d?location=' + loc, ms)
  ]);
  const c = nowJ.now || {};
  if (!nowPlausible(c)) {
    // 抛给 fetchWeatherAny 换免费源：宁可换一家，也别把错现象画到屏上
    throw new Error('qweather now 不可信: text=' + String(c.text || '') + ' vis=' + String(c.vis));
  }
  const d = (dayJ.daily || [])[0] || {};
  const clock = s => /^\d{2}:\d{2}$/.test(String(s || '')) ? String(s) : '';
  return {
    temp: num(c.temp),
    feels: num(c.feelsLike),
    humidity: num(c.humidity),
    wind: num(c.windSpeed),
    code: null, // 设备画图标只认 text，这里不翻译和风的 icon 码
    // 只写"此刻"：把 daily 的白天天气拼成"雾转晴"会让图标停在最坏那一半
    text: String(c.text || '').trim() || '—',
    hi: num(d.tempMax),
    lo: num(d.tempMin),
    pop: num(d.pop),
    sunrise: clock(d.sunrise),
    sunset: clock(d.sunset),
    provider: 'qweather'
  };
}

// 天气按顺序降级：和风（配了才试）→ Open-Meteo → wttr.in，全挂就抛（上层用上一份快照兜底）
export async function fetchWeatherAny(lat, lon, qw) {
  const tries = [];
  if (qw) tries.push(() => fetchWeatherQWeather(lat, lon, qw));
  tries.push(fetchWeather, fetchWeatherWttr);
  const errors = [];
  for (const fn of tries) {
    try { return await fn(lat, lon); } catch (e) { errors.push(String(e.message || e)); }
  }
  const err = new Error('天气全部源失败: ' + errors.join(' | '));
  err.errors = errors;
  throw err;
}

// 可选：空气质量。open-meteo 的 air-quality 同样免 key，但是独立上游（另一个域名，冷启动要多一次
// TLS 握手，超时给得和天气一样宽），挂了绝不能拖累天气 —— 调用方一律 .catch(() => null)。
// 口径必须和 aqiLevel 的国标 HJ633 一致：open-meteo 实测根本没有中国尺度变量（只有 us_aqi/european_aqi），
// 之前抓 us_aqi 是美标 EPA 尺度，数值和标签两套口径混用，分级基本必错（美标 71 ≠ 国标"良"）。
// 所以改抓 PM2.5/PM10 原始浓度，按 HJ633 的 IAQI 分段线性自算，取污染物子指数的最大值。
// 注意：官方周报用 24 小时均值，这里拿的是实时浓度，数字可能比官方略偏，但档位与国产天气 App 同尺度。
const PM25_BP = [[0, 35, 0, 50], [35, 75, 50, 100], [75, 115, 100, 150], [115, 150, 150, 200],
  [150, 250, 200, 300], [250, 350, 300, 400], [350, 500, 400, 500]];
const PM10_BP = [[0, 50, 0, 50], [50, 150, 50, 100], [150, 250, 100, 150], [250, 350, 150, 200],
  [350, 420, 200, 300], [420, 500, 300, 400], [500, 600, 400, 500]];

function iaqi(c, bp) {
  if (c == null || !(c >= 0)) return null;
  if (c >= bp[bp.length - 1][1]) return 500;
  for (let i = 0; i < bp.length; i++) {
    const b = bp[i];
    if (c <= b[1]) {
      return Math.round((b[3] - b[2]) / (b[1] - b[0]) * (c - b[0]) + b[2]);
    }
  }
  return 500;
}

export async function fetchAirQuality(lat, lon) {
  const u = 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=' + lat +
    '&longitude=' + lon + '&current=pm2_5,pm10';
  const j = JSON.parse(await fetchText(u, 6000));
  const c = j && j.current;
  const pm25 = c && c.pm2_5 != null ? Math.round(c.pm2_5) : null;
  const i25 = iaqi(c && c.pm2_5, PM25_BP);
  const i10 = iaqi(c && c.pm10, PM10_BP);
  // 两个子指数都拿不到才算失败；单边缺失时 Math.max 会把 null 当 0，只剩另一边起作用
  if (i25 == null && i10 == null) throw new Error('air-quality 没给 pm2_5/pm10');
  const aqi = Math.max(i25 || 0, i10 || 0);
  return { aqi: aqi, aqiText: aqiLevel(aqi), pm25: pm25 };
}

// 分级按国标 HJ633 的阈值段，标签用中文，屏上才看得懂
export function aqiLevel(a) {
  return a <= 50 ? '优' : a <= 100 ? '良' : a <= 150 ? '轻度' : a <= 200 ? '中度' : a <= 300 ? '重度' : '严重';
}

// 可选：农历/法定节假日。挂了就直接跳过，核心显示不依赖它。
export async function fetchHolidayApi(tmpl, ymd) {
  const u = tmpl.replace('{date}', ymd);
  const j = JSON.parse(await fetchText(u, 4000));
  const d = j && (j.data || j);
  if (!d) return null;
  return {
    lunar: d.lunar && (d.lunar.monthCn || d.lunar.lunar_year_cnn) ? String(d.lunar.monthCn + d.lunar.dayCn) : '',
    holidayName: (d.holiday && d.holiday.name) || d.name || '',
    isHoliday: !!(d.holiday && d.holiday.holiday) || (j.type && j.type.type === 2)
  };
}

// 单向历：img.owspace.com 对缺图返回非 200（常见 478），这里四项一起判，
// 结论交给设备端再复核一次（设备才是真正要显示它的人）。
export function calendarUrl(y, md) {
  return 'https://img.owspace.com/Public/uploads/Download/' + y + '/' + md + '.jpg';
}

export async function probeCalendar(url) {
  const out = { url, ok: false, status: 0, type: '', bytes: 0 };
  // CDN 只坏 TLS 不坏源站（2026-10-19 实测：证书过期但 80 端口 200+真 JPEG），
  // 所以传输层失败时降级到 http 再试一次；内容四重校验一步不少，降级不等于放水。
  const cands = [url, url.replace(/^https:/i, 'http:')];
  for (let i = 0; i < cands.length; i++) {
    const u = cands[i];
    if (i && u === cands[0]) break;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Range: 'bytes=0-65535' }, signal: ctl.signal });
      out.url = u;
      out.status = r.status;
      out.type = r.headers.get('content-type') || '';
      const buf = await r.arrayBuffer();
      out.bytes = buf.byteLength;
      const head = new Uint8Array(buf.slice(0, 4));
      const isJpeg = head[0] === 0xff && head[1] === 0xd8;
      const isPng = head[0] === 0x89 && head[1] === 0x50;
      out.ok = (r.status === 200 || r.status === 206) && out.bytes > 8000 && (isJpeg || isPng);
      if (out.ok || i === cands.length - 1) return out;
      // 拿到了合法 HTTP 响应只是内容不对 = 源站活着，换协议也是同一张图，别重试
      if (out.status) return out;
    } catch (e) {
      const c = e && e.cause;
      const code = c && (c.errno || c.code) ? String(c.errno || c.code) + ' ' : '';
      out.error = code + String((e && e.message) || e);
    } finally {
      clearTimeout(t);
    }
  }
  return out;
}

// 给设备端的"每日轮换槽位"：同一天恒定，跨天才变
export function slotOf(dayKey, listLen, salt) {
  if (!listLen) return 0;
  return fnv1a(salt + '-' + dayKey) % listLen;
}

// —— 热度聚合（今日热点标题行右侧那一小条点缀）—————————————————
// 只收"免登录、免签名"就能拿到的公开 JSON 接口。2026-10-17 在本机（国内出口）实测：
//   ✅ api.bilibili.com/x/web-interface/popular   200 JSON
//   ✅ api.zhihu.com/topstory/hot-list            200 JSON（www.zhihu.com 那三条要登录：401/403）
//   ✅ movie.douban.com/j/search_subjects         200 JSON
//   ❌ 微博热搜 s.weibo.com 302 / weibo.com/ajax 403 / m.weibo.cn 432→passport，全要 SUB cookie
//   ❌ 猫眼 piaofang.maoyan.com 403，看板接口要签名头
//   ❌ rsshub.app 与 vvhan/tenapi/oioweb 这类免费聚合 API 直接连不上（000）
// 结论：自建 RSSHub 也解决不了微博——它仍然要你喂 cookie 并定期续。为一条点缀行不值，
// 所以这一栏就三家，任何一家挂了只是少一段，全挂则整条不显示。
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// 每条原文不截，整行的长度由 fitHot 按标题行可用宽度分配。
// 之前固定每条 10 字：三家拼出来才 651px，而右侧有 945px 可用 —— 短标题被砍断、长行又填不满，两头都亏。
const HOT_SEP = '  ｜  ';

async function fetchJson(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 6000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/plain, */*' }, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

// 热榜标题比新闻标题更"野生"：知乎带"如何看待…？"外壳、B站带【独家】前缀和【总第196集】尾巴、
// 书名号在窄行里纯属浪费。所以只拆壳、不截断 —— 截多长由 fitHot 按整行像素预算决定。
export function cleanHot(s) {
  let t = cleanTitle(s)
    .replace(/【[^】]{0,14}】/g, ' ')
    .replace(/[《》〈〉「」『』“”"]/g, ' ')
    .replace(/[？?！!。，,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/^(如何看待|如何评价|为什么|如何理解|怎样看待|如何|怎样)\s*/, '').trim();
  return t;
}

// 点缀行字号 17px。三档：
//   全角（汉字、｜、书名号）advance 就是字号 17；
//   省略号 U+2026 在 CJK 字体里也是整宽，必须按 17 算 —— 按半角算会少算 8px，
//   而 fitHot 恰恰是靠这个数字决定要不要再退一个字；
//   空格只有 0.3em，按 9 算会把整行的预算白扔掉几十字（分隔符里就有 8 个空格）。
// 其余半角一律 9px：屏上大写字母实测能到 12px，这部分低估由 layout 的 30px 余量兜。
export function hotWidth(s) {
  let w = 0;
  for (const ch of String(s || '')) {
    const c = ch.codePointAt(0);
    w += c > 0x2e80 ? 17 : c === 0x2026 ? 17 : c === 0x20 ? 5 : 9;
  }
  return w;
}

/**
 * 三家热榜拼成一行塞进区块标题行右侧。预算不够时不是"从右边整段丢掉"，
 * 而是每次都从当前最宽的那一段退一个字，直到整行装得下：
 * 短标题因此能整条留下，长标题被均匀压缩，三家的视觉宽度也大致对齐。
 */
export function fitHot(hot, budget) {
  const list = (hot || []).filter(h => h && h.label && h.text);
  if (!list.length) return '';
  const full = list.map(h => [...String(h.text)]);
  const shown = full.map(a => a.slice());
  const width = i => hotWidth(list[i].label + '·' + shown[i].join(''))
    + (shown[i].length < full[i].length ? 17 : 0);   // 省略号也要占位，否则最后一轮会超线
  const total = () => shown.reduce((t, _, i) => t + width(i), 0) + hotWidth(HOT_SEP) * (list.length - 1);
  // 每退一个汉字窄 17px、半角至少 9px，所以一定会停；只剩一个字还挤不下（比如只剩一家
  // 且标题极长）就不再退，交给设备端 ellipsize 兜底。
  while (total() > budget) {
    let k = -1;
    for (let i = 0; i < shown.length; i++) {
      if (shown[i].length > 1 && (k < 0 || width(i) > width(k))) k = i;
    }
    if (k < 0) break;
    shown[k].pop();
  }
  return list.map((h, i) => h.label + '·' + shown[i].join('')
    + (shown[i].length < full[i].length ? '…' : '')).join(HOT_SEP);
}

export async function fetchHot() {
  const one = async fn => { try { return await fn(); } catch (e) { return null; } };
  const [zh, bl, db] = await Promise.all([
    one(async () => {
      const j = JSON.parse(await fetchJson('https://api.zhihu.com/topstory/hot-list?limit=3'));
      const d = (j.data || [])[0];
      const t = d && d.target && (d.target.title_area ? d.target.title_area.text : d.target.title);
      return t ? { label: '知乎', text: cleanHot(t) } : null;
    }),
    one(async () => {
      const j = JSON.parse(await fetchJson('https://api.bilibili.com/x/web-interface/popular?ps=5'));
      const d = j.code === 0 && (j.data.list || []).find(x => x && x.title);
      return d ? { label: 'B站', text: cleanHot(d.title) } : null;
    }),
    one(async () => {
      const j = JSON.parse(await fetchJson('https://movie.douban.com/j/search_subjects?type=movie&tag=%E7%83%AD%E9%97%A8&sort=rank&page_limit=5&page_start=0'));
      const d = (j.subjects || []).find(x => x && x.title);
      return d ? { label: '豆瓣', text: cleanHot(d.title) + (d.rate ? ' ' + d.rate : '') } : null;
    })
  ]);
  return [zh, bl, db].filter(Boolean);
}
