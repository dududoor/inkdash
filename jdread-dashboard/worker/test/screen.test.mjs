// 端到端离线测试：用假 fetch 顶掉外部网络，验证
//   1) 版面几何铺满 1448 且不重叠、不溢出
//   2) 同一分钟内多次同步，band hash 不抖（脏区判定成立）
//   3) 跨天才换内容；源全挂 / 天气全挂时能退回上一份快照
// 跑法：node test/screen.test.mjs

import { DEFAULT_CONFIG, normalize } from '../src/config.js';
import { buildScreen, hashContent } from '../src/screen.js';
import { CANVAS, STATUS_H, GAP, NEWS_HEAD, NEWS_MIN_PITCH, NEWS_MAX_PITCH, NEWS_PREF_PITCH, NEWS_MAX_ITEMS, NEWS_TARGET_ITEMS, FLAP_ROW_H, SECTION_SUB_W, HOT_SUB_W } from '../src/layout.js';
import { hotWidth } from '../src/collect.js';

let fail = 0;
function ok(cond, msg) {
  if (!cond) { fail++; console.log('  FAIL ' + msg); }
}

const DAY = '20261016';
const NOW = Date.UTC(2026, 9, 16, 3, 0, 0); // 北京时间 11:00
const BASE = 'http://device.test';          // 假装这是设备拉快照时用的 origin

function rss(name, prefix, hour) {
  const titles = [];
  for (let i = 1; i <= 5; i++) titles.push(prefix + '第' + i + '条测试标题内容需要足够长一点点才可以过噪声阈值');
  const items = titles.map((t, i) =>
    '<item><title>' + t + '</title><link>https://x/' + encodeURIComponent(t) + '</link>' +
    '<pubDate>' + new Date(Date.UTC(2026, 9, 16, hour, 30 - i * 5)).toUTCString() + '</pubDate></item>').join('');
  return '<?xml version="1.0"?><rss version="2.0"><channel><title>' + name + '</title>' + items + '</channel></rss>';
}

const FEEDS = {
  'https://sspai.com/feed': rss('少数派', '少数派', 2),
  'https://www.ifanr.com/feed': rss('爱范儿', '爱范儿', 1),
  'https://www.oschina.net/news/rss': rss('OSCHINA', '开源中国', 0),
  'https://techcrunch.com/feed/': rss('TechCrunch', '科技 crunch', 23),
  'https://www.ruanyifeng.com/blog/atom.xml':
    '<?xml version="1.0"?><feed>' + Array.from({ length: 5 }, (_, i) =>
      '阮一峰第' + (i + 1) + '则内容也要足够长一点点才可以').map((t, i) =>
      '<entry><title>' + t + '</title><link href="https://y/' + i + '"/><updated>' +
      new Date(Date.UTC(2026, 9, 16, 1, 20 - i * 5)).toISOString() + '</updated></entry>').join('') + '</feed>'
};

const WX = {
  current: { temperature_2m: 21.4, relative_humidity_2m: 66, apparent_temperature: 20.1, weather_code: 3, wind_speed_10m: 12.3 },
  daily: { temperature_2m_max: [24], temperature_2m_min: [17], precipitation_probability_max: [40], sunrise: ['2026-10-16T06:12'], sunset: ['2026-10-16T17:38'] }
};

let netMode = {
  weatherFail: false, feedsFail: false, calStatus: 478, hotFail: false,
  doubanCalls: 0,
  hotQ: '如何看待洛阳博物馆回应闭馆一年，称新馆运行超 15 年需要升级，辟谣洛阳挖出「传国玉玺」？',
  hotB: '【独家】《凡人修仙传之慕兰之战》第20集【总第196集】'
};

function res(body, status, type) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: k => (String(k).toLowerCase() === 'content-type' ? type : null) },
    text: async () => body,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new Uint8Array(16).buffer
  };
}

globalThis.fetch = async function (url) {
  const u = String(url);
  if (u.startsWith('https://api.open-meteo.com')) {
    if (netMode.weatherFail) throw new Error('mock weather down');
    return res(JSON.stringify(WX), 200, 'application/json');
  }
  if (u.startsWith('https://wttr.in')) {
    if (netMode.weatherFail) throw new Error('mock wttr down');
    return res(JSON.stringify({ current_condition: [{ temp_C: '21' }] }), 200, 'application/json');
  }
  if (u.startsWith('https://img.owspace.com')) {
    if (netMode.calStatus === 200) return res('image', 200, 'image/jpeg');
    return res('{"error":"nope"}', 478, 'application/json');
  }
  // 三家热榜：只有免登录就能出 JSON 的接口，形状照线上真实响应裁剪
  if (u.startsWith('https://api.zhihu.com/topstory/hot-list') ||
      u.startsWith('https://api.bilibili.com/x/web-interface/popular') ||
      u.startsWith('https://movie.douban.com/j/search_subjects')) {
    if (netMode.hotFail) throw new Error('mock hot down');
    if (u.startsWith('https://api.zhihu.com')) {
      return res(JSON.stringify({ data: [{ target: { title_area: { text: netMode.hotQ } }, detail_text: '799 万热度' }] }), 200, 'application/json');
    }
    if (u.startsWith('https://api.bilibili.com')) {
      return res(JSON.stringify({ code: 0, data: { list: [{ title: netMode.hotB, stat: { view: 2666973 } }] } }), 200, 'application/json');
    }
    netMode.doubanCalls++;
    return res(JSON.stringify({ subjects: [{ title: '希望', rate: '5.5', url: 'https://movie.douban.com/subject/36179101/' }] }), 200, 'application/json');
  }
  if (netMode.feedsFail) throw new Error('mock feed down');
  if (FEEDS[u]) return res(FEEDS[u], 200, 'application/rss+xml');
  throw new Error('mock 404 ' + u);
};

function geoCheck(screen, tag) {
  const bs = screen.bands;
  ok(bs.length > 0, tag + ': 有 band');
  ok(bs[0].rect[1] === 0, tag + ': 第一条从 y=0 开始');
  let prev = null;
  bs.forEach(b => {
    const [x, y, w, h] = b.rect;
    ok(x === 0 && w === CANVAS.w, tag + ': ' + b.id + ' 满宽');
    ok(h > 0 || b.id === 'news', tag + ': ' + b.id + ' 高度为正');
    if (prev) ok(y >= prev.rect[1] + prev.rect[3], tag + ': ' + b.id + ' 与上一条不重叠');
    ok(y + h <= CANVAS.h, tag + ': ' + b.id + ' 不溢出屏幕');
    prev = b;
  });
  const last = bs[bs.length - 1];
  ok(last.type === 'status', tag + ': 最后一条是 status');
  ok(last.rect[1] + last.rect[3] === CANVAS.h, tag + ': status 贴住底边');
  // 不留白：除 status 外，最后一条内容带必须把 status 顶到画布底部
  ok(CANVAS.h - STATUS_H - (bs[bs.length - 2].rect[1] + bs[bs.length - 2].rect[3]) <= GAP,
    tag + ': 内容带与 status 之间不剩空隙（实际 ' + (CANVAS.h - STATUS_H - (bs[bs.length - 2].rect[1] + bs[bs.length - 2].rect[3])) + 'px）');
}

const cfg = normalize(DEFAULT_CONFIG);
const s1 = await buildScreen(cfg, NOW, null, BASE);
geoCheck(s1, '默认版面');
const newsBand = s1.bands.find(b => b.type === 'newslist');
const flapBand = s1.bands.find(b => b.type === 'flapboard');
const footBand = s1.bands.find(b => b.type === 'lights');

console.log('版面: ' + s1.bands.map(b => b.id + '@' + b.rect[1] + 'x' + b.rect[3]).join(' '));
console.log('新闻: ' + newsBand.items.length + ' 条 行距 ' + newsBand.pitch + '（丢弃 ' + newsBand.dropped + '）');
console.log('看板: 池 ' + flapBand.rows.length + ' 个 / 屏上 ' + flapBand.rotate.visible + ' 行 / 高 ' + flapBand.rect[3]);

ok(newsBand.items.length >= 4, '假源应至少合出 4 条新闻');
ok(flapBand.rect[3] === 34 + GAP + 3 * FLAP_ROW_H, '屏上固定 3 行，池子里第 4 个靠翻转出场');
ok(flapBand.rowH === FLAP_ROW_H, '看板行高按带高反推下来给设备端与预览共用，实际 ' + flapBand.rowH);
ok(flapBand.rows.length === 4, '默认 4 个 provider 打开（够演示轮播）');
ok(s1.lock.ok === false && s1.lock.status === 478, '478 应判为取图失败，交给设备端彩蛋');
ok(footBand.groups.every(g => g.lines.length === 3), '脚注每组 3 行（版面按 3 行给高）');
ok(footBand.at === '11:00', '同步时刻 = 北京时间 11:00，实际 ' + footBand.at);

// —— 新契约：打卡项 / 二维码 / 诗词轮换候选 / 新闻原文链接
const midBand = s1.bands.find(b => b.type === 'mid');
const poemBand = s1.bands.find(b => b.type === 'poem');
ok(Array.isArray(midBand.habits) && midBand.habits.length === 4, 'mid 带应带 4 个打卡项');
ok(!('sudoku' in midBand), '数独彻底下线，mid 带不再有 sudoku 字段');
ok(midBand.qr && midBand.qr.url === 'http://device.test/admin', '二维码地址取请求 origin，实际 ' + (midBand.qr && midBand.qr.url));
if (midBand.qr) {
  const q = midBand.qr;
  const shapeOk = q.rows.length === q.size && q.rows.every(r => r.length === q.size && /^[01]+$/.test(r));
  ok(shapeOk, '二维码 rows 必须是 size×size 的 0/1 字符串');
  ok(q.size % 4 === 1 && q.size >= 21, '版本对得上：size=' + q.size);
  ok(q.rows[0].indexOf('1111111') === 0, '左上角定位图形完整');
}
ok(poemBand.poems.length === cfg.poem.picks, '诗词候选 ' + poemBand.poems.length + ' 首，配置要 ' + cfg.poem.picks);
ok(poemBand.poems[0].line1 === poemBand.line1, '候选首句即屏上主推句');
ok(newsBand.items.every(n => /^https?:\/\//.test(n.url)), '每条新闻都带可点开的原文链接');

// —— 新闻带向诗词带"伸手"有上限，省出的高度归诗句字号，不摊成第 11 条窄行
const newsWant = NEWS_HEAD + GAP + NEWS_MAX_ITEMS * NEWS_PREF_PITCH;
ok(newsBand.rect[3] <= newsWant, '新闻带高封顶：' + newsBand.rect[3] + ' ≤ ' + newsWant);
ok(newsBand.items.length <= NEWS_MAX_ITEMS, '屏上 ' + newsBand.items.length + ' 条，不排第 11 条');
ok(poemBand.rect[3] >= 240, '富余交给诗词带：高 ' + poemBand.rect[3]);
// 封顶前新闻能拿到的 = 屏高 - status - 各带间隙 - 其余固定带；让出的部分必须整份落到诗词带头上
const spare = CANVAS.h - STATUS_H - GAP * (s1.bands.length - 1)
  - 118 - (34 + GAP + 3 * FLAP_ROW_H) - 240 - 252 - 96;
ok(newsBand.rect[3] + poemBand.rect[3] === spare + 240,
  '新闻让出的 ' + (spare - newsWant) + 'px 整份落到诗词带：诗词带 ' + poemBand.rect[3] + 'px');

// —— 热度点缀行：三家各一条拼成一行，画在标题行右侧，且当天定版
const hotText = newsBand.hotText || '';
console.log('热度行: ' + hotText);
ok(/^知乎·/.test(hotText) && /B站·/.test(hotText) && /豆瓣·/.test(hotText), '三家都在：' + hotText);
// 标题行右侧可写宽度 = 1072 - 22(左右内缩) - 今日热点(4×20+3×3=89) - 16(间隙) = 945，
// 服务端排这行时再让出 30px 给"半角字母实测比估宽"的误差，就是 HOT_SUB_W。
// 这条断言防的是回退成"每条固定十字"：那种写法整行只有 651px，右边白着一截还喊装不下。
const hotW = hotWidth(hotText);
ok(hotW <= SECTION_SUB_W, '点缀行要放得进标题行右侧：估宽 ' + hotW + 'px / ' + SECTION_SUB_W + 'px');
ok(hotW >= HOT_SUB_W - 60, '点缀行要铺满标题行：估宽 ' + hotW + 'px，预算 ' + HOT_SUB_W + 'px');
ok(hotText.indexOf('如何看待') < 0 && hotText.indexOf('？') < 0 && hotText.indexOf('【') < 0 && hotText.indexOf('《') < 0,
  '问句外壳与书名号要拆掉：' + hotText);
netMode.hotQ = '换成另一条完全不同的热搜标题，用来验证当天定版有没有生效';
const sHot = await buildScreen(cfg, NOW + 5 * 60000, s1, BASE);
const hot2 = sHot.bands.find(b => b.type === 'newslist').hotText || '';
ok(hot2 === hotText, '同一天内热榜实时换了也不该改屏，实际 ' + hot2);
ok(sHot.bands.find(b => b.type === 'newslist').hash === newsBand.hash, '热榜抖动不该把新闻带判脏');
netMode.hotQ = '如何看待洛阳博物馆回应闭馆一年，称新馆运行超 15 年需要升级，辟谣洛阳挖出「传国玉玺」？';
netMode.hotFail = true;
const sNoHot = await buildScreen(cfg, NOW + 60 * 60000, null, BASE);
ok(!(sNoHot.bands.find(b => b.type === 'newslist').hotText || ''), '热榜三家全挂时点缀行为空，设备端退回诊断文本');
netMode.hotFail = false;

// —— header 必须 1:1 还原 mock：日期写成"年月日"、星期用全称，设备端不再自己加工
const hd = s1.bands.find(b => b.type === 'header');
ok(/^\d{4}年\d{1,2}月\d{1,2}日$/.test(hd.date), 'header.date 用"年月日"，实际 ' + hd.date);
ok(/^星期[一二三四五六日]$/.test(hd.weekday), 'header.weekday 用全称，实际 ' + hd.weekday);
ok(typeof hd.wx.temp === 'number' && hd.wx.text.length > 0, 'header.wx 给得出温度与文字');

// —— 空闲切页：阈值和取图地址都由服务端下发，设备端不写死
ok(s1.lock.idleSec === cfg.lock.idleSec, 'lock.idleSec 原样下发，实际 ' + s1.lock.idleSec);
ok(s1.lock.url === '/card.jpg', '默认让设备走 worker 的 /card.jpg 代理，实际 ' + s1.lock.url);
ok(/^https:\/\/img\.owspace\.com\/Public\/uploads\/Download\/\d{4}\/\d{4}\.jpg$/.test(s1.lock.origin),
  'lock.origin 是当天单向历原图，实际 ' + s1.lock.origin);
// 抖动档只影响设备端出图，不能把信息页拖着重画；脏值必须落回默认而不是抛异常
ok(s1.lock.dither === 'fs', 'lock.dither 默认下发 fs，实际 ' + s1.lock.dither);
ok(normalize({ lock: { dither: 'Atkinson ' } }).lock.dither === 'atkinson', '大小写/空格写法该认下来');
ok(normalize({ lock: { dither: 'blurry' } }).lock.dither === 'fs', '不认识的值该落回默认');
ok(normalize({ lock: { dither: ['fs'] } }).lock.dither === 'fs', '手抖成数组也不能崩，落默认');
{
  const atk = normalize(Object.assign({}, DEFAULT_CONFIG, { lock: Object.assign({}, DEFAULT_CONFIG.lock, { dither: 'atkinson' }) }));
  const sAtk = await buildScreen(atk, NOW, null, BASE);
  ok(sAtk.lock.dither === 'atkinson', '后台改抖动档要能下发，实际 ' + sAtk.lock.dither);
  ok(sAtk.contentHash === s1.contentHash, '抖动档不该让信息页重画一帧（contentHash 不变）');
}
// 抖动档只影响设备本地怎么渲染图，协议里已经没有云端推图；这一档变化绝不能判脏。
{
  const mk = (d, dev) => normalize(Object.assign({}, DEFAULT_CONFIG, {
    _device: dev,
    lock: Object.assign({}, DEFAULT_CONFIG.lock, { dither: d })
  }));
  const a = await buildScreen(mk('fs', { ip: '192.0.2.20', port: 8787, n: 7 }), NOW, null, BASE);
  const b = await buildScreen(mk('atkinson', { ip: '192.0.2.20', port: 8787, n: 7 }), NOW, null, BASE);
  ok(a.lock.dither === 'fs' && b.lock.dither === 'atkinson', '抖动档要能下发给设备');
  ok(a.contentHash === b.contentHash, '换档只动 lock.dither，不该让信息页重画');
  ok(!a.lock.standby && !a.lock.shutdown && !a.lock.boot && !a.lock.local, '云端图片指令块已从协议里删除');
  const g = a.bands.find(x => x.type === 'lights').groups.find(x => x.title === '熄屏');
  ok(g.lines[g.lines.length - 1] === '本机管理 7 张 · 灭屏轮播', '屏脚按设备上报的本机张数，实得 ' + g.lines[g.lines.length - 1]);
  const none = await buildScreen(mk('fs', null), NOW, null, BASE);
  const g2 = none.bands.find(x => x.type === 'lights').groups.find(x => x.title === '熄屏');
  ok(g2.lines[g2.lines.length - 1] === '灭屏图在设备页管理', '设备没报过时不写凭空的 0 张');
}
// 轮换是设备本地状态，候选列表只要不变，这一带就不该被判脏
const s1b = await buildScreen(cfg, NOW + 60000, null, BASE);
ok(s1b.bands.find(b => b.type === 'poem').hash === poemBand.hash, '同样的候选列表 poem hash 必须一致');
ok(s1b.bands.find(b => b.type === 'mid').hash === midBand.hash, '同一个 origin 下二维码 hash 稳定');
// 换 origin 才该变脏：这证明 base 只影响它真正影响的东西
const s1c = await buildScreen(cfg, NOW + 60000, null, 'http://other.test');
ok(s1c.bands.find(b => b.type === 'mid').hash !== midBand.hash, 'origin 变了二维码该变脏');
ok(s1c.bands.find(b => b.type === 'poem').hash === poemBand.hash, 'origin 变了不该波及诗词带');
// KV 免费档单值 32KiB，整份快照必须留足余量
const kb = Math.round(JSON.stringify(s1).length / 1024);
ok(kb < 26, 'screen.json 体积 ' + kb + 'KiB，离 32KiB 上限还有余量');
console.log('快照体积: ' + kb + ' KiB  二维码 ' + (midBand.qr ? midBand.qr.size + ' 模块' : '无'));

// —— 脏区：同一内容、不同分钟，hash 必须完全一致
const s2 = await buildScreen(cfg, NOW + 10 * 60000, s1, BASE);
ok(s2.bands.length === s1.bands.length, '两次同步 band 数一致');
s1.bands.forEach((b, i) => {
  ok(b.hash === s2.bands[i].hash, '同内容 10 分钟后 ' + b.id + ' hash 不该变（' + b.hash + ' vs ' + s2.bands[i].hash + '）');
});
ok(s2.contentHash === s1.contentHash, 'contentHash 不该因时间漂移而变');
ok(s2.bands.find(b => b.id === 'foot').at !== s1.bands.find(b => b.id === 'foot').at, 'foot.at 确实在变（证明被排除是对的）');

// —— 跨天：内容带必须换
const s3 = await buildScreen(cfg, NOW + 24 * 3600 * 1000, s2, BASE);
const poem1 = s1.bands.find(b => b.type === 'poem').hash;
const poem3 = s3.bands.find(b => b.type === 'poem').hash;
ok(poem1 !== poem3, '跨天诗词/宜忌必须换');
ok(s3.dayKey === 20261017, '跨天后 dayKey = 20261017，实际 ' + s3.dayKey);

// —— 全挂降级：用上一份快照
netMode = { weatherFail: true, feedsFail: true, calStatus: 478, doubanCalls: netMode.doubanCalls || 0 };
const s4 = await buildScreen(cfg, NOW + 20 * 60000, s3, BASE);
ok(s4.meta.staleWeather === true, '天气全挂应标 stale');
ok(s4.weather && s4.weather.temp === 21, '天气退回上一份快照');
ok(s4.bands.find(b => b.id === 'news').items.length === s3.bands.find(b => b.id === 'news').items.length, '新闻源全挂时退回上一份的条数');
geoCheck(s4, '降级版面');

// —— 撑爆配置：全开 + 6 行 + 14 条新闻，也不能溢出屏幕
netMode = { weatherFail: false, feedsFail: false, calStatus: 478, doubanCalls: netMode.doubanCalls || 0 };
const fat = normalize(Object.assign({}, DEFAULT_CONFIG, {
  quotaVisible: 6, newsCount: 14,
  quota: DEFAULT_CONFIG.quota.map(q => Object.assign({}, q, { on: true }))
}));
const s5 = await buildScreen(fat, NOW, null, BASE);
geoCheck(s5, '满载版面');
console.log('满载: ' + s5.bands.map(b => b.id + '@' + b.rect[1] + 'x' + b.rect[3]).join(' ') + ' 新闻 ' + s5.bands.find(b => b.type === 'newslist').items.length + ' 条');
ok(s5.bands.find(b => b.type === 'flapboard').rect[3] === 34 + GAP + 6 * FLAP_ROW_H, '6 个 provider 全开时看板 6 行');

// 新闻带内部：行距铺满后剩余空隙必须小于一行，否则就是"大面积留白"
function innerCheck(band, tag) {
  const area = band.rect[3] - NEWS_HEAD - GAP;
  const left = area - band.items.length * band.pitch;
  ok(left >= 0 && left < NEWS_MIN_PITCH, tag + ': 新闻带内部只剩 ' + left + 'px 富余（< ' + NEWS_MIN_PITCH + '）');
}
innerCheck(newsBand, '默认');
innerCheck(s5.bands.find(b => b.type === 'newslist'), '满载');

// —— 只留一条带也不能溢出（flex 独占）
const one = normalize(Object.assign({}, DEFAULT_CONFIG, { bands: ['news'] }));
const s6 = await buildScreen(one, NOW, null, BASE);
geoCheck(s6, '单带版面');
ok(s6.bands[0].rect[3] === CANVAS.h - STATUS_H - GAP, '单条 flex 带吃掉全部高度，实际 ' + s6.bands[0].rect[3]);
innerCheck(s6.bands[0], '单带');
ok(s6.bands[0].items.length > newsBand.items.length, '版面变高时自动把候补新闻填进来（' + newsBand.items.length + ' → ' + s6.bands[0].items.length + '）');

// —— 关掉额度看板：它让出的高度必须换成资讯条数，而不是整份转给诗词带
{
  const noQuota = normalize(Object.assign({}, DEFAULT_CONFIG, {
    bands: DEFAULT_CONFIG.bands.filter(id => id !== 'quota')
  }));
  const sNq = await buildScreen(noQuota, NOW, null, BASE);
  geoCheck(sNq, '无额度带');
  const nq = sNq.bands.find(b => b.type === 'newslist');
  const nqPoem = sNq.bands.find(b => b.type === 'poem');
  ok(!sNq.bands.some(b => b.type === 'flapboard'), '额度看板确实不在版面里');
  ok(nq.rect[3] > newsWant, '新闻带吃下看板让出的高度：' + nq.rect[3] + ' > ' + newsWant);
  ok(nq.items.length > NEWS_MAX_ITEMS, '条数跟着涨：' + nq.items.length + ' 条（默认封顶 ' + NEWS_MAX_ITEMS + '）');
  ok(nq.items.length === NEWS_TARGET_ITEMS, '排到目标条数：' + nq.items.length + ' 条，目标 ' + NEWS_TARGET_ITEMS);
  ok(nq.pitch >= NEWS_MIN_PITCH && nq.pitch <= NEWS_MAX_PITCH, '行距仍在可读区间：' + nq.pitch);
  ok(nqPoem.rect[3] === 240, '诗词带不再接收新闻让出的像素：' + nqPoem.rect[3]);
  // 多出来的那一条是从中带借的：新闻涨多少，中带就矮多少，诗词带不动
  const nqMid = sNq.bands.find(b => b.type === 'mid');
  ok(nqMid.rect[3] < 252, '中带让出高度：' + nqMid.rect[3] + ' < 252');
  ok(nqMid.rect[3] >= 232, '中带不低于倒计时/二维码的底线：' + nqMid.rect[3]);
  // 新闻涨多少，中带就该矮多少：两条带加上其余固定带正好铺满一屏
  const rest = CANVAS.h - STATUS_H - 5 * GAP
    - sNq.bands.find(b => b.type === 'header').rect[3]
    - nqPoem.rect[3]
    - sNq.bands.find(b => b.type === 'lights').rect[3];
  ok(nq.rect[3] + nqMid.rect[3] === rest, '借的高度一分不多一分不少：' + nq.rect[3] + ' + ' + nqMid.rect[3] + ' = ' + rest);
  innerCheck(nq, '无额度带');
}

// —— 服务全被关掉（版面开关还勾着）：不再留空看板、也不隐藏，改补 3 条示意板。
// 2027-01-02 起改为：额度板「开=一定看得到（没配服务就给示意），关=一定看不到」，
// 让版面开关成为唯一可见开关，消除"勾还亮着却没生效"的困惑。
{
  const offAll = normalize(Object.assign({}, DEFAULT_CONFIG, {
    quota: DEFAULT_CONFIG.quota.map(q => Object.assign({}, q, { on: false }))
  }));
  const sOff = await buildScreen(offAll, NOW, null, BASE);
  geoCheck(sOff, '服务全关');
  const flapOff = sOff.bands.find(b => b.type === 'flapboard');
  ok(!!flapOff, '服务全关时额度板仍在（补示意板，不留空）');
  ok(flapOff && flapOff.rows.length === 3, '补 3 条示意板，实际 ' + (flapOff && flapOff.rows.length));
  ok(flapOff && flapOff.rotate.visible === 3, '示意板屏上 3 行');
  ok(flapOff && flapOff.rows.every(r => String(r.id).indexOf('demo') === 0), '示意板行都是 demo 种子');
  const nOff = sOff.bands.find(b => b.type === 'newslist');
  ok(nOff.items.length === newsBand.items.length, '看板仍在，新闻条数不因缺服务而变：' + nOff.items.length);
  const footOff = sOff.bands.find(b => b.type === 'lights').groups.find(g => g.title === '同步');
  ok(footOff.lines.some(l => l.indexOf('额度 示意 3') >= 0), '底栏写「额度 示意 3」而非"未启用"：' + footOff.lines.join(' | '));
}

// —— 倒计时兜底：用户倒数日不足时，左列用系统推算的补满 4 条，用户自填的排最前（首行优先）
{
  for (const [tag, list] of [
    ['空倒计时', []],
    ['全是过期日', [{ label: '旧甲', date: '2020-01-01' }, { label: '旧乙', date: '2021-05-05' }]]
  ]) {
    const c = normalize(Object.assign({}, DEFAULT_CONFIG, { countdowns: list }));
    const s = await buildScreen(c, NOW, null, BASE);
    const m = s.bands.find(b => b.type === 'mid');
    ok(Array.isArray(m.countdowns) && m.countdowns.length === 4, tag + '：mid 补满 4 条，实际 ' + (m.countdowns || []).length);
    ok(m.countdowns.every(x => x.days >= 0), tag + '：补出的倒数日都未过期');
    ok(m.countdowns.every(x => x.label && /^\d{4}-\d{2}-\d{2}$/.test(x.date)), tag + '：补出的条目有标签和日期');
  }
  // 用户只填了 1 条未过期的：它排最前（首行），其余用系统推算的补满到 4 条
  const c2 = normalize(Object.assign({}, DEFAULT_CONFIG, { countdowns: [{ label: '自定义', date: '2026-12-25' }] }));
  const s2 = await buildScreen(c2, NOW, null, BASE);
  const m2 = s2.bands.find(b => b.type === 'mid');
  ok(m2.countdowns.length === 4, '用户 1 条 → 补满到 4 条，实际 ' + m2.countdowns.length);
  ok(m2.countdowns[0].label === '自定义', '用户自填排首行，实际首行 ' + m2.countdowns[0].label);
  ok(new Set(m2.countdowns.map(x => x.label)).size === 4, '4 条标签不重复：' + m2.countdowns.map(x => x.label).join(','));
}



// —— 豆瓣热评行数调大要当天生效（2026-10-31 用户实测：2 改成 4 后屏上还是 2 条）
// 根因：抓取时按 rows 截断并写进当天快照，"当天已有就复用"导致新行数要等明天
{
  const db4 = normalize(Object.assign({}, DEFAULT_CONFIG, {
    douban: Object.assign({}, DEFAULT_CONFIG.douban, { rows: 4 })
  }));
  // 1) 缓存里只有 2 条、快照没记抓取行数（旧版本快照）→ 必须补抓一次
  const prev = JSON.parse(JSON.stringify(s1));
  prev.douban = [
    { tag: '片A', title: '短评一', src: '豆瓣', ts: 0 },
    { tag: '片B', title: '短评二', src: '豆瓣', ts: 0 }
  ];
  delete prev.doubanWant;
  const before = netMode.doubanCalls;
  const sUp = await buildScreen(db4, NOW, prev, BASE);
  ok(netMode.doubanCalls > before, '行数调大且没记"按几行抓过"时要补抓豆瓣');
  ok(sUp.doubanWant === 0, '补抓没拿到数据时不记行数，下一轮还能重试');

  // 2) 缓存够当前行数（4 条，且记过 rows=4）→ 一个请求都不发，4 行直接上屏
  const prev2 = JSON.parse(JSON.stringify(s1));
  prev2.douban = [1, 2, 3, 4].map(i => ({ tag: '片' + i, title: '短评' + i, src: '豆瓣', ts: 0 }));
  prev2.doubanWant = 4;
  const before2 = netMode.doubanCalls;
  const sOk = await buildScreen(db4, NOW, prev2, BASE);
  ok(netMode.doubanCalls === before2, '缓存够当前行数时不该再打豆瓣');
  const pinned = sOk.bands.find(b => b.type === 'newslist').items.filter(x => x.pinned);
  ok(pinned.length === 4, '4 条豆瓣热评都进可见区，实际 ' + pinned.length);
}

// —— hashContent 对 lock 的易变字段不敏感
const s7 = JSON.parse(JSON.stringify(s1));
s7.lock.bytes = 999999; s7.lock.status = 500;
ok(hashContent(s7) === s1.contentHash, 'contentHash 不该被 lock.bytes/status 抖动');

// —— 单向历探测退避：失败后不能锁死全天，但退避窗口内也不许再敲站点的门
// （2026-10-19 上游 CDN 证书炸过一次，重试策略要"当天自愈"和"别被拉黑"两头都占）
{
  let hits = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function (url) {
    if (String(url).includes('owspace')) { hits++; throw new Error('fetch failed'); }
    return realFetch(url);
  };
  const T = NOW + 25 * 60000;
  const b1 = await buildScreen(cfg, T, null, BASE);
  ok(b1.calendar.ok === false && b1.calendar.fails === 1, '首探失败记 fails=1（https+http 各试一次，共 ' + hits + ' 击）');
  ok(hits === 2, '一次探测最多两个协议各一击，实际 ' + hits);
  const b2 = await buildScreen(cfg, T + 60000, b1, BASE);
  ok(hits === 2, '5 分钟退避窗口内不再探测');
  ok(b2.calendar.fails === 1 && b2.calendar.nextTry > 0, '失败态与 nextTry 原样带进新快照');
  const b3 = await buildScreen(cfg, T + 6 * 60000, b2, BASE);
  ok(hits === 4, '窗口到期后恰好再探一轮，实际 ' + hits);
  ok(b3.calendar.fails === 2, '二次失败计数 +1（下次窗口翻倍，封顶 60 分钟）');
  globalThis.fetch = realFetch;
}

console.log(fail === 0 ? '\nscreen: fail=0' : '\nscreen: FAIL=' + fail);
process.exit(fail ? 1 : 0);
