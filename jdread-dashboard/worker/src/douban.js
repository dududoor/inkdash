// 豆瓣热评：把"热门/热映影片的高赞短评"变成新闻带里的几行点缀。
//
// 为什么不用原来的 RSS：https://movie.douban.com/feed/review/movie 抓的是影评，
// 标题长得像「Heroes（评论：怪奇物语 第五季）」—— 那是影评人的自拟标题，不是给人看的一句话。
// 真正"寥寥数字、犀利有趣"的是短评（interests），所以这里改走两个接口：
//   片单  GET https://movie.douban.com/j/search_subjects?type=movie|tv&tag=热门&sort=recommend
//   短评  GET https://m.douban.com/rexxar/api/v2/movie/{id}/interests?order_by=hot
// 实测（2026-10-17）：interests 不带 Referer 直接 400；api.douban.com/v2 已下线（403 invalid_apikey）；
// m.douban.com/rexxar/api/v2/movie/nowintheater 与 /movie/showing 都是 404 traversal_error。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const MOBILE = 'https://m.douban.com/movie/';

// 墨水屏 + Android 4.4 的系统字体画不出 emoji 和杂项符号，上屏就是一排豆腐块。
// 热评里 emoji 极多（😅😆📽️），必须在服务端剥干净，不能指望设备端兜。
// 注意不能整段砍 U+2000–206F：中文引号“”、破折号—、省略号…都在这个区间里，
// 一刀切会把正常短评啃出窟窿，所以只点名剥 emoji/符号/箭头那几段。
const NOT_INK = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{E000}-\u{F8FF}]/gu;

// 豆瓣用户爱在短评开头挂话题标签（#2026PYIFF# / # 79 Cannes），那是给自己看的，不是给屏看的
const LEAD_TAG = /^[\s#]*[#＃][^\s#]{0,24}[#＃]?[\s#]*/;

export function cleanComment(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(NOT_INK, '');
  t = t.replace(/[\u200b-\u200f\u2060-\u2064\ufeff]/g, '');
  t = t.replace(LEAD_TAG, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

// 长热评里也常有能独立成立的第一句；整条太长上不了屏时退而取它，
// 但只在切出来的这段仍然够长时才用 —— 否则宁可这部片不出一条，也别上屏半句话。
function firstClause(t, minChars, maxChars) {
  const m = t.split(/(?<=[。！？!?；;…])/);
  for (const part of m) {
    const p = part.trim();
    if (p.length >= minChars && p.length <= maxChars) return p;
  }
  return '';
}

async function getJson(url, referer, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 6000);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: referer || MOBILE },
      signal: ctl.signal
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// 片单。type=movie/tv 都用 search_subjects；tv 是必须的：怪奇物语那类剧集不在 movie 榜里，
// 而豆瓣剧集的热评往往比电影更好笑。
export async function fetchSubjects(lists, limit, ms) {
  // 每个片单各收各的、最后按声明顺序拼：如果用 Promise.all 往同一个数组 push，
  // 谁先返回谁排前面，同一份配置两次跑能挑出不同的片子，热评就跟着飘。
  const groups = await Promise.all((lists || []).map(async l => {
    const u = 'https://movie.douban.com/j/search_subjects?type=' + encodeURIComponent(l.type || 'movie')
      + '&tag=' + encodeURIComponent(l.tag || '热门') + '&sort=recommend&page_limit=' + (l.limit || 8) + '&page_start=0';
    try {
      const j = await getJson(u, 'https://movie.douban.com/', ms);
      return (j.subjects || []).filter(s => s && s.id).map(s => ({
        id: String(s.id), title: String(s.title || '').trim(), rate: String(s.rate || '').trim()
      }));
    } catch (e) {
      return []; // 一个片单挂了不影响另一个
    }
  }));
  const out = [], seen = {};
  groups.forEach(g => g.forEach(s => {
    if (seen[s.id]) return;
    seen[s.id] = 1;
    out.push(s);
  }));
  return out.slice(0, limit || 8);
}

function score(it) {
  return Number(it && it.vote_count) || 0;
}

// "犀利有趣"量不出来，但有两个可靠信号：带感叹/反问的短评基本就是有态度的那一句；
// 半句英文夹在中文信息板上既突兀，4.4 的系统字体还可能缺字形。
// 所以按"赞数 × 口味权重"排，而不是纯按赞数 —— 实测纯赞数会选出
// 「Gemma将会在Avengers 5中回归」这种粉丝向剧透（207 赞），
// 把「不要帮邻居带孩子！不要帮邻居带孩子！」（113 赞）这种真好玩的压下去。
export function tasteWeight(t) {
  const s = String(t || '');
  let w = 1;
  if (/[！!？?]/.test(s)) w *= 1.3;
  else if (/…$/.test(s)) w *= 1.15;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (latin / Math.max(1, s.length) > 0.3) w *= 0.4;
  return w;
}

/**
 * 从一部片的热评里挑一条能上屏的。
 * 口径：够短（默认 6~30 字）、够多人认（默认 ≥20 赞）、剥掉 emoji 和话题标签之后还成立。
 * 长评只在"第一句独立成立"时降级采用。
 */
export function pickComment(ints, cfg) {
  const c = cfg || {};
  const maxChars = Number(c.maxChars) || 30;
  const minChars = Number(c.minChars) || 6;
  const minVote = Number(c.minVote) || 20;
  const short = [], fallback = [];
  (ints || []).forEach(it => {
    const t = cleanComment(it.comment);
    const v = score(it);
    if (!t || v < minVote) return;
    if (t.length >= minChars && t.length <= maxChars) short.push({ t, v });
    else if (t.length > maxChars) {
      const cl = firstClause(t, Math.max(minChars, 10), maxChars);
      if (cl) fallback.push({ t: cl, v });
    }
  });
  const rank = (a, b) => (b.v * tasteWeight(b.t) - a.v * tasteWeight(a.t)) || (a.t.length - b.t.length);
  short.sort(rank);
  fallback.sort(rank);
  const pick = short[0] || fallback[0];
  return pick ? pick.t : '';
}

export async function fetchSubjectsComments(subjects, cfg, ms) {
  const c = cfg || {};
  const items = [];
  for (const s of subjects) {
    if (items.length >= (Number(c.rows) || 2)) break;
    try {
      const j = await getJson('https://m.douban.com/rexxar/api/v2/movie/' + s.id
        + '/interests?count=' + (Number(c.probeCount) || 20) + '&order_by=hot',
        'https://m.douban.com/movie/subject/' + s.id + '/', ms);
      const text = pickComment(j.interests, c);
      if (text) {
        items.push({
          // tag 槽放片名：设备端把它画成带框标签，正好是"这句话是关于哪部片的"
          tag: s.title, title: text,
          src: s.rate ? '豆瓣 ' + s.rate : '豆瓣',
          url: 'https://movie.douban.com/subject/' + s.id + '/',
          ts: 0
        });
      }
    } catch (e) { /* 单片失败跳过，剩下的继续 */ }
  }
  return items;
}

/**
 * 一天只抓一次：热评不像新闻，同一天内反复抓既没意义又会被豆瓣限流。
 * 返回值直接进快照按 dayKey 缓存，调用方负责"当天已有就不再来"。
 */
export async function fetchDouban(cfg, ms) {
  const c = cfg || {};
  if (c.on === false) return { items: [], skipped: true };
  const lists = Array.isArray(c.lists) && c.lists.length
    ? c.lists : [{ type: 'movie', tag: '热门', limit: 6 }, { type: 'tv', tag: '热门', limit: 5 }];
  const subjects = await fetchSubjects(lists, Number(c.subjects) || 8, ms);
  if (!subjects.length) return { items: [], error: '片单取不到（豆瓣可能限流）' };
  const items = await fetchSubjectsComments(subjects, c, ms);
  return { items, error: items.length ? '' : '片单有 ' + subjects.length + ' 部，但没挑出够短够赞的短评' };
}
