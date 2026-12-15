// 配置：默认值 + 归一化 + 读回时遮蔽 token。
// 设备端只读 /screen.json，所有可定制项都在这里。

import { cleanCloudUrl } from './cloud.js';

export const DEFAULT_CONFIG = {
  location: { name: '上海', lat: 31.2304, lon: 121.4737 },
  bands: ['header', 'quota', 'news', 'poem', 'mid', 'foot'],
  quotaVisible: 3,
  quotaRotateEveryMin: 10,
  // 4 个示范 provider 打开、屏上只显示 3 行 —— 首次开机就能看到翻转轮播真的在动。
  // 用户填好真实接口后，把 demo 的 on 关掉即可。
  quota: [
    { id: 'qoder', name: 'Qoder', type: 'demo', on: true, unit: 'Cr', total: 1000, resetAt: '10/31' },
    { id: 'workbuddy', name: 'WorkBuddy', type: 'demo', on: true, unit: '次', total: 500, resetAt: '11/01' },
    { id: 'tre', name: 'Tre', type: 'demo', on: false, unit: 'Mtok', total: 100, resetAt: '每月1日' },
    { id: 'codex', name: 'Codex', type: 'demo', on: true, unit: '周额', total: 100, resetAt: '周日' },
    { id: 'zcode', name: 'Zcode', type: 'demo', on: false, unit: '点', total: 2000, resetAt: '11/15' },
    { id: 'comate', name: 'Comate', type: 'demo', on: false, unit: '次', total: 300, resetAt: '每日0点' },
    { id: 'kimiwork', name: 'Kimi Work', type: 'demo', on: true, unit: 'Mtok', total: 60, resetAt: '每月1日' },
    { id: 'step', name: '阶跃AI Studio', type: 'demo', on: false, unit: '点', total: 800, resetAt: '11/20' }
  ],
  // 2026-10-17 用 work/feed-probe.mjs 在 dev 服务器上逐个实测过（状态码 + 能解析出的条数 + 样例标题），
  // 下面这些是国内直连、当次就返回真 RSS 的：IT之家 / SolidOT / 少数派 / 爱范儿 / 阮一峰 / OSCHINA /
  // TechCrunch / The Verge / 极客公园 / 界面新闻 / 量子位 / 新智元。
  // 实测取不到、已排除：36氪、机器之心、澎湃、观察者网、MIT科技评论中文、cnBeta、果壳、快科技、
  // 三易生活、时光网、流媒体网、科技日报、第一财经、阿里云开发者、知识分子、至顶网(TLS)、PaperWeekly、
  // MovieWeb、pchome；虎嗅 / HuggingFace / Hacker News / TechCrunch 偶发超时（TechCrunch 慢但能通）。
  // 影视娱乐这一格不走 RSS（豆瓣电影 feed 是影评人自拟文章名，上屏看不出说什么），
  // 改由下面的 douban 配置抓热门/热映高赞短评。
  sources: [
    { name: 'IT之家', url: 'https://www.ithome.com/rss/' },
    { name: 'SolidOT', url: 'https://www.solidot.org/index.rss' },
    { name: '少数派', url: 'https://sspai.com/feed' },
    { name: '爱范儿', url: 'https://www.ifanr.com/feed' },
    { name: '阮一峰', url: 'https://www.ruanyifeng.com/blog/atom.xml' },
    { name: 'OSCHINA', url: 'https://www.oschina.net/news/rss' },
    { name: '极客公园', url: 'https://www.geekpark.net/rss' },
    { name: '界面新闻', url: 'https://a.jiemian.com/index.php?m=article&a=rss' },
    { name: '量子位', url: 'https://www.qbitai.com/feed' },
    { name: '新智元', url: 'https://www.aiera.com.cn/feed' },
    { name: 'TechCrunch', url: 'https://techcrunch.com/feed/' },
    { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' }
  ],
  newsCount: 9,
  newsPerSource: 3,
  // 豆瓣这一格不再走 RSS：原来那个 feed 是影评，标题形如「Heroes（评论：怪奇物语 第五季）」，
  // 是影评人自拟的文章名，上屏完全看不出在说什么。改成抓热门/热映影片的高赞短评，
  // tag 槽放片名，一天只抓一次（热评不是新闻，反复抓只会被豆瓣限流）。
  douban: {
    on: true,
    // 占新闻带末尾几行；newsCount 会相应少给普通新闻几行，保证它一定上得了屏
    rows: 2,
    minVote: 20,
    minChars: 6,
    // 30 不是随手定的：新闻行单行字号 28px、可用宽约 800px，一行也就 ~28 个汉字，
    // 再长就会被设备端拦腰截断成半句话。超长的热评走"取第一句"降级，而不是整条塞进来。
    maxChars: 30,
    subjects: 12,
    probeCount: 20,
    lists: [
      { type: 'movie', tag: '热门', limit: 6 },
      { type: 'tv', tag: '热门', limit: 5 }
    ]
  },
  poem: { on: true, picks: 6 },
  // 打卡只有"今天做没做"这一件事需要状态，状态存在设备本地，服务端只发项目定义。
  // 名称限 4 字：版面里这一列只有 ~250px 宽，长了会挤掉右侧的连续天数。
  habits: [
    { id: 'sleep', name: '早睡' },
    { id: 'sport', name: '运动' },
    { id: 'read', name: '阅读' },
    { id: 'code', name: '写码' }
  ],
  mid: { on: true },
  foot: { on: true },
  countdowns: [
    { label: '双十一', date: '2026-11-11' },
    { label: '元旦', date: '2027-01-01' },
    { label: '春节', date: '2027-02-06' },
    { label: '考研', date: '2026-12-26' }
  ],
  // url 留空时用"最近一次设备拉到 screen.json 的那个 origin"（KV 里的 lastBase），
  // 这样内网 dev 服务器和 workers.dev 生产环境都自动指向各自能扫到的地址。
  qr: { on: true, label: '扫码进后台', url: '', publicBase: '' },
  holidayApi: '',
  // 云端只接管 /screen.json 内容（只读）；上传/删除/扫描等控制面仍走本机。
  // 地址填了才允许打开，避免开关开着但设备不知道去哪儿取。
  cloud: { on: false, url: '' },
  refresh: { mode: 'REAGL', fullAt: [6, 12, 18], pollSec: 300 },
  lock: {
    calendarTmpl: 'https://img.owspace.com/Public/uploads/Download/{{year}}/{{mmdd}}.jpg',
    probe: true,
    eggAfterFails: 3,
    // 单向历在设备端抖成 16 灰阶的方式：fs=芬罗德-斯坦伯格（过渡最顺）、
    // atkinson=麦金塔那种（丢 1/4 误差，平色区更干净、黑白更硬）、off=只量化不扩散（渐变会断成色带）
    dither: 'fs',
    // 无操作多少秒后自动切到单向历；0 表示不切，一直停在信息页
    idleSec: 300,
    // 设备只连内网、不一定出得了公网，所以单向历统一走 worker 的 /card.jpg 代理
    viaProxy: true,
    // 预取缓存：站点提前放了未来几天的日历图（占位除外），一次多抓几张按天存 KV，
    // 设备提前落盘，等那天真到直接用本地文件、不再敲上游。见 src/calcache.js。
    calOn: true,
    // 窗口：从今天起往后抓几天。实体版提前一年开卖，图早就做好了、只是分批放上网，
    // 2026-11-06 实测源站已放到"今天+29"（1106..1205 全 200、1206 起 404），
    // 所以窗口直接开满一个月；摸到前沿后连续 6 天没货会自动收手，不会天天敲站点。
    calAhead: 30,
    calEveryDays: 5   // 复核节奏：攒够这个间隔才重跑一批（覆盖不足时自动改成每天一轮）
  },
  admin: { note: 'KV 里的 token 是明文存储，请勿填公司主账号凭证' }
};

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  if (over === undefined || over === null) return clone(base);
  if (Array.isArray(base) || Array.isArray(over)) return clone(over);
  if (!isObj(base) || !isObj(over)) return clone(over);
  const out = {};
  const keys = new Set(Object.keys(base).concat(Object.keys(over)));
  keys.forEach(k => { out[k] = k in over ? deepMerge(base[k], over[k]) : clone(base[k]); });
  return out;
}

function clone(v) {
  return JSON.parse(JSON.stringify(v === undefined ? null : v));
}

export function normalize(raw) {
  // KV 脏数据（手改成数组/字符串）不能让整条出屏链路抛异常，先落回默认对象
  const c = deepMerge(DEFAULT_CONFIG, isObj(raw) ? raw : {});
  // 这些字段下面都要按对象取属性；deepMerge 对数组/字符串是整体替换（数组还会吞掉
  // 动态挂上的 pollSec 等字段），所以类型不对时一律换回默认对象。
  ['location', 'refresh', 'lock', 'qr', 'poem', 'douban', 'cloud', 'mid', 'foot'].forEach(k => {
    if (!isObj(c[k])) c[k] = clone(DEFAULT_CONFIG[k]);
  });
  c.quotaVisible = Math.max(1, Math.min(6, Number(c.quotaVisible) || 3));
  c.quotaRotateEveryMin = Math.max(1, Math.min(720, Number(c.quotaRotateEveryMin) || 10));
  c.newsCount = Math.max(1, Math.min(14, Number(c.newsCount) || 9));
  c.newsPerSource = Math.max(1, Math.min(6, Number(c.newsPerSource) || 3));
  const db = isObj(c.douban) ? c.douban : {};
  c.douban = {
    on: db.on !== false,
    // rows 上限卡到 4：新闻带一共就 9~14 行，热评占太多会把真新闻挤没
    rows: Math.max(0, Math.min(4, Number(db.rows) === 0 ? 0 : (Number(db.rows) || 2))),
    minVote: Math.max(0, Math.min(100000, Number(db.minVote) || 20)),
    minChars: Math.max(2, Math.min(40, Number(db.minChars) || 6)),
    // 兜底默认必须和上面的 DEFAULT 与 douban.js 里的 ||30 同口径：清空输入框时
    // Number('')=0 会走 ||，这里若写 46 就静默绕过了"~28 汉字一行、超了被设备拦腰截断"的上限
    maxChars: Math.max(8, Math.min(120, Number(db.maxChars) || 30)),
    subjects: Math.max(1, Math.min(20, Number(db.subjects) || 12)),
    probeCount: Math.max(5, Math.min(50, Number(db.probeCount) || 20)),
    lists: (Array.isArray(db.lists) && db.lists.length ? db.lists : clone(DEFAULT_CONFIG.douban.lists))
      .filter(x => x && (x.type || x.tag))
      .slice(0, 4)
      .map(x => ({ type: x.type === 'tv' ? 'tv' : 'movie', tag: String(x.tag || '热门').slice(0, 12), limit: Math.max(1, Math.min(20, Number(x.limit) || 8)) }))
  };
  // 抖动方式是枚举：KV 被手改成别的值会让设备每次退回默认，这里先归一化，别把脏值下发出去
  const dither = String(c.lock.dither || '').trim().toLowerCase();
  c.lock.dither = ['fs', 'atkinson', 'off'].indexOf(dither) >= 0 ? dither : DEFAULT_CONFIG.lock.dither;
  c.refresh.pollSec = Math.max(30, Math.min(3600, Number(c.refresh.pollSec) || 300));
  {
    const cl = isObj(c.cloud) ? c.cloud : {};
    const curl = cleanCloudUrl(cl.url);
    c.cloud = { on: cl.on === true && !!curl, url: curl };
  }
  c.quota = (c.quota || []).filter(x => x && x.id).map(x => ({
    id: String(x.id), name: String(x.name || x.id),
    type: x.type === 'json' || x.type === 'manual' ? x.type : 'demo',
    on: x.on !== false, unit: x.unit || '', total: x.total, used: x.used, resetAt: x.resetAt || '',
    url: x.url || '', usedPath: x.usedPath || '', totalPath: x.totalPath || '', remainPath: x.remainPath || '',
    unitPath: x.unitPath || '', resetAtPath: x.resetAtPath || '',
    headers: isObj(x.headers) ? x.headers : {}, timeoutMs: Number(x.timeoutMs) || 7000
  }));
  c.sources = (c.sources || []).filter(x => x && x.url).map(x => ({ name: String(x.name || x.url).slice(0, 20), url: x.url }));
  c.countdowns = (c.countdowns || []).filter(x => x && x.date).map(x => ({ label: String(x.label || '').slice(0, 8), date: x.date }));
  // 打卡一列最多 4 项：再多功能格就压到点不动了，触屏热区必须留够
  c.habits = (c.habits || []).filter(x => x && x.id).slice(0, 4).map(x => ({
    id: String(x.id).slice(0, 16), name: String(x.name || x.id).slice(0, 4)
  }));
  c.poem = Object.assign({}, c.poem, { picks: Math.max(1, Math.min(8, Number(c.poem && c.poem.picks) || 6)) });
  c.bands = Array.isArray(c.bands) && c.bands.length ? c.bands : clone(DEFAULT_CONFIG.bands);
  // 版面顺序是设计的一部分：后台"版面开关"只管显不显示，不该管排在哪。
  // 取消再勾选一个开关，前端会把 id push 到数组尾巴（2026-10-19 用户实测：额度带
  // 跳到倒数第二行）。这里统一按 DEFAULT 顺序归位，认不出的 id 保持原有相对次序放最后。
  {
    const canon = DEFAULT_CONFIG.bands;
    c.bands = c.bands
      .map((id, i) => ({ id: id, i: i }))
      .sort((a, b) => {
        const oa = canon.indexOf(a.id), ob = canon.indexOf(b.id);
        if (oa < 0 || ob < 0) return (oa < 0 ? 1 : 0) - (ob < 0 ? 1 : 0) || a.i - b.i;
        return oa - ob;
      })
      .map(x => x.id);
  }
  return c;
}

// 给配置页回显时把 header 里的凭证打码，但保留 key 名
export function mask(c) {
  const out = clone(c);
  (out.quota || []).forEach(q => {
    Object.keys(q.headers || {}).forEach(k => {
      if (/authorization|token|key|cookie|secret/i.test(k)) q.headers[k] = '••••••';
    });
  });
  return out;
}
