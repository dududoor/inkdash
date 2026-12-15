// 新闻抓取的两件事：feed 解析要能同时吃 RSS/Atom，标题清洗要"只剥栏目号、不啃正文"。
// 清洗规则最怕的是误伤，所以正反例都得钉住 —— 少剥一次只是屏上多几个字，多剥一次是把新闻抽掉。
import { cleanTitle, cleanHot, fitHot, hotWidth, parseFeed } from '../src/collect.js';
import { HOT_SUB_W } from '../src/layout.js';

let fail = 0;
function eq(name, got, want) {
  const ok = got === want;
  if (!ok) fail++;
  console.log((ok ? 'OK   ' : 'FAIL ') + name + (ok ? '' : '\n     实得 ' + JSON.stringify(got) + '\n     期望 ' + JSON.stringify(want)));
}

// ---- 该剥的 ----
eq('周刊带期号', cleanTitle('科技爱好者周刊（第 415 期）：3D 版《看不见的城市》'), '3D 版《看不见的城市》');
eq('早报竖线', cleanTitle('早报｜iPhone Duo开启预购，发货排到明年'), 'iPhone Duo开启预购，发货排到明年');
eq('栏目标题', cleanTitle('本周看什么 | 最近值得一看的 13 部作品'), '最近值得一看的 13 部作品');
eq('方头括号', cleanTitle('【重磅】英伟达发布新架构'), '英伟达发布新架构');
eq('尾部活动后缀', cleanTitle('Building AI Systems That Learn from Reality｜QCon上海'), 'Building AI Systems That Learn from Reality');

// ---- 不该剥的 ----
eq('冒号在正文里', cleanTitle('一面专注体验，一面表达个性：麦金獭钢化膜体验'), '一面专注体验，一面表达个性：麦金獭钢化膜体验');
eq('书名是正文', cleanTitle('16天！他用Opus 5.5把《小王子》做成3D游戏'), '16天！他用Opus 5.5把《小王子》做成3D游戏');
eq('影评出处要留', cleanTitle('论高级的配置对狗血剧的重要性 (评论: 嫁金钗)'), '论高级的配置对狗血剧的重要性 (评论: 嫁金钗)');
eq('普通冒号短句', cleanTitle('注意：今天下午有发布会'), '注意：今天下午有发布会');
eq('太短不动', cleanTitle('公告'), '公告');

// ---- cleanHot：只拆壳，不截断。截多长是 fitHot 按整行像素预算决定的事 ----
eq('知乎问句外壳', cleanHot('如何看待洛阳博物馆回应闭馆一年，称新馆运行超 15 年需要升级，辟谣洛阳挖出「传国玉玺」？'),
  '洛阳博物馆回应闭馆一年 称新馆运行超 15 年需要升级 辟谣洛阳挖出 传国玉玺');
eq('B站前缀与集数尾巴', cleanHot('【独家】《凡人修仙传之慕兰之战》第20集【总第196集】'), '凡人修仙传之慕兰之战 第20集');
eq('英文短标题原样', cleanHot('DeepSeek崩了'), 'DeepSeek崩了');

// ---- fitHot：整行的像素预算怎么分。老写法每条砍十字，651px 就把 945px 的位子空着 ----
const H3 = [
  { label: '知乎', text: cleanHot('如何看待洛阳博物馆回应闭馆一年，称新馆运行超 15 年需要升级，辟谣洛阳挖出「传国玉玺」？') },
  { label: 'B站', text: cleanHot('【独家】《凡人修仙传之慕兰之战》第20集【总第196集】') },
  { label: '豆瓣', text: '给阿嬷的情书 9.3' }
];
eq('没有热榜就不出字', fitHot([], HOT_SUB_W), '');
eq('只剩一家且装得下时不加省略号', fitHot([{ label: '知乎', text: '短标题' }], HOT_SUB_W), '知乎·短标题');

const fat = fitHot(H3, HOT_SUB_W);
console.log('     预算 ' + HOT_SUB_W + 'px → ' + fat + '（' + hotWidth(fat) + 'px）');
eq('装得进预算', hotWidth(fat) <= HOT_SUB_W, true);
eq('要铺满，不许再空一截', hotWidth(fat) >= HOT_SUB_W - 60, true);
eq('装得下的那条整条留下', fat.indexOf('B站·凡人修仙传之慕兰之战 第20集') >= 0, true);
eq('最短的那条更要整条留下', fat.indexOf('豆瓣·给阿嬷的情书 9.3') >= 0, true);

const thin = fitHot(H3, 560);
console.log('     预算 560px → ' + thin + '（' + hotWidth(thin) + 'px）');
eq('挤的时候三家都在', /知乎·/.test(thin) && /B站·/.test(thin) && /豆瓣·/.test(thin), true);
eq('挤的时候也铺到接近预算', hotWidth(thin) <= 560 && hotWidth(thin) >= 500, true);
// 挤到三家都得退字时，退的顺序按"当前谁最宽谁先退"，所以三家的段宽大致对齐，
// 不会出现一家占了大半行、另外两家只剩两三个字的偏心排法。
const segs = thin.split('｜').map(s => hotWidth(s.trim()));
eq('三家被压缩的程度接近，不出现一家独大', Math.max(...segs) - Math.min(...segs) <= 60, true);

// ---- parseFeed：RSS2.0 与 Atom 混着解 ----
const xml = `<?xml version="1.0"?><rss><channel>
<item><title>科技爱好者周刊（第 9 期）：例句一条长新闻</title><link>https://a/b</link><pubDate>Wed, 14 Oct 2026 08:00:00 GMT</pubDate><description>&lt;p&gt;摘要&lt;/p&gt;</description></item>
<item><title>另一条</title><link>https://c/d</link></item>
</channel></rss>
<feed><entry><title>Atom 条目</title><link href="https://e/f"/><updated>2026-10-14T00:00:00Z</updated></entry></feed>`;
const items = parseFeed(xml, '测试源');
eq('解出条数', items.length, 3);
eq('标题已清洗', items[0] && items[0].title, '例句一条长新闻');
eq('Atom 的 link[href]', items[2] && items[2].link, 'https://e/f');
eq('摘要去了 HTML', items[0] && items[0].summary, '摘要');
eq('来源打标', items[1] && items[1].source, '测试源');

console.log('\nnews: fail=' + fail);
process.exitCode = fail ? 1 : 0;
