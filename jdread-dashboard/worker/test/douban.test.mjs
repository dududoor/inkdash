// 豆瓣热评：清洗不能啃掉中文标点、挑句要"短且高赞"、接口挂了不能把整个新闻带拖垮。
// 这个源的坑全在"看起来能用其实上屏是豆腐块/半句话"，所以正反例都得钉住。
import { cleanComment, pickComment, tasteWeight, fetchSubjects, fetchSubjectsComments, fetchDouban } from '../src/douban.js';

let fail = 0;
function eq(name, got, want) {
  const ok = got === want;
  if (!ok) fail++;
  console.log((ok ? 'OK   ' : 'FAIL ') + name + (ok ? '' : '\n     实得 ' + JSON.stringify(got) + '\n     期望 ' + JSON.stringify(want)));
}
function ok(cond, name) {
  if (!cond) fail++;
  console.log((cond ? 'OK   ' : 'FAIL ') + name);
}

// ---- cleanComment：该剥的 ----
eq('剥 emoji', cleanComment('雷翻了，哪来的山寨土炮版《普罗米修斯》😅'), '雷翻了，哪来的山寨土炮版《普罗米修斯》');
eq('剥多个 emoji 和变体选择符', cleanComment('太逗了😆 如果换成马苏 那得更好看…😂'), '太逗了 如果换成马苏 那得更好看…');
eq('剥开头话题标签', cleanComment('#2026PYIFF#战斗爽这块，160分钟内除中间俗套笑话外'), '战斗爽这块，160分钟内除中间俗套笑话外');
eq('剥开头带空格的话题标签', cleanComment('# 79 Cannes 达到了怪兽韩影巅峰'), '79 Cannes 达到了怪兽韩影巅峰');
eq('压空白', cleanComment('  一句\n  话   两处   空格  '), '一句 话 两处 空格');
eq('剥零宽字符', cleanComment('看不\u200b见\u200d的城市'), '看不见的城市');

// ---- cleanComment：不该剥的（最容易误伤的一段）----
eq('中文引号必须留着', cleanComment('宁静的沿海村庄“霍普港”被怪物盯上'), '宁静的沿海村庄“霍普港”被怪物盯上');
eq('破折号必须留着', cleanComment('它不是恐怖片——它是一部喜剧'), '它不是恐怖片——它是一部喜剧');
eq('省略号必须留着', cleanComment('朴珍荣好帅啊……男帅女美'), '朴珍荣好帅啊……男帅女美');
eq('书名号必须留着', cleanComment('恭喜《旺达幻视》三部曲全员封神'), '恭喜《旺达幻视》三部曲全员封神');
eq('正文中间的 # 不是标签，不能剥', cleanComment('看完只想说 # 号外'), '看完只想说 # 号外');

// ---- pickComment ----
const C = (comment, vote_count) => ({ comment, vote_count });
eq('取赞最多的短评', pickComment([C('一般般吧', 30), C('我的天啊，漫威也能进戛纳了', 398), C('还行', 200)], {}), '我的天啊，漫威也能进戛纳了');
eq('低于最少赞数的一律不要', pickComment([C('神作', 3), C('烂片', 5)], { minVote: 20 }), '');
eq('长评只在第一句独立成立时降级采用', pickComment([C('前一个小时师从斯皮尔伯格。然后在最后不断反复的动作戏中彻底崩掉了，完全不知为何物。', 187)], { maxChars: 30 }), '前一个小时师从斯皮尔伯格。');
eq('长评第一句仍然太长就不采用，宁可空着', pickComment([C('这一整段没有句号所以永远切不出合规的一句只能整体放弃', 500)], { maxChars: 20 }), '');
eq('太短的不要，免得屏上一行只有俩字', pickComment([C('好看', 900), C('一会好看一会不好看', 750)], { minChars: 6 }), '一会好看一会不好看');
eq('赞数相同取更短的', pickComment([C('一二三四五六七八九十', 100), C('一二三四五六', 100)], {}), '一二三四五六');
eq('先剥 emoji 再判长度：剥完太短就落选', pickComment([C('好看😅', 900), C('这剧情逻辑正常得有点不正常了', 80)], { minChars: 6 }), '这剧情逻辑正常得有点不正常了');
eq('空数组不炸', pickComment([], {}), '');
eq('没有 vote_count 字段当作 0 赞', pickComment([{ comment: '一句挺长的短评内容' }], { minVote: 20 }), '');

// ---- 口味加权：这是 2026-10-17 实测抓出来的真实反例 ----
eq('带感叹号的热评要压过半句英文的粉丝向剧透',
  pickComment([C('Gemma将会在Avengers 5中回归', 207), C('不要帮邻居带孩子！不要帮邻居带孩子！不要帮邻居带孩子！', 113)], { minChars: 6, maxChars: 30 }),
  '不要帮邻居带孩子！不要帮邻居带孩子！不要帮邻居带孩子！');
eq('赞数差距悬殊时仍以赞数为准，不能因为有感叹号就翻盘',
  pickComment([C('以现在的行情来看这剧情逻辑正常得都有点不正常了', 4331), C('太好看了吧！', 30)], { minChars: 6, maxChars: 30 }),
  '以现在的行情来看这剧情逻辑正常得都有点不正常了');
ok(tasteWeight('不要帮邻居带孩子！') > tasteWeight('不要帮邻居带孩子'), '感叹号要加权');
ok(tasteWeight('Gemma将会在Avengers 5中回归') < tasteWeight('中文短句一条'), '半句英文要减权');
ok(tasteWeight('宁静的沿海村庄“霍普港”') === tasteWeight('中文短句一条'), '中文标点不该被当成外文减权');

// ---- fetchSubjects：需要 Referer，一个片单挂了不能连累另一个 ----
{
  const seen = [];
  globalThis.fetch = async (u, o) => {
    seen.push({ u: String(u), ref: o.headers.Referer });
    if (/type=tv/.test(String(u))) throw new Error('片单挂了');
    return { ok: true, json: async () => ({ subjects: [{ id: '1', title: '甲', rate: '7.8' }, { id: '1', title: '重复', rate: '' }, { id: '2', title: '乙', rate: '' }] }) };
  };
  const s = await fetchSubjects([{ type: 'movie', tag: '热门' }, { type: 'tv', tag: '热门' }], 8);
  eq('同 id 去重', s.length, 2);
  eq('保留片名和评分', s[0].title + '/' + s[0].rate, '甲/7.8');
  ok(seen.length === 2, '两个片单都发过请求');
  ok(seen.every(x => x.ref === 'https://movie.douban.com/'), '片单请求要带 movie.douban.com 的 Referer');
  ok(/tag=%E7%83%AD%E9%97%A8/.test(seen[0].u), 'tag 要 URL 编码：' + seen[0].u);
}

// ---- fetchSubjectsComments：够 rows 就停，挑不出的片跳过 ----
{
  const hits = [];
  globalThis.fetch = async (u, o) => {
    const id = String(u).match(/movie\/(\d+)\/interests/);
    hits.push({ id: id && id[1], ref: o.headers.Referer });
    if ((id && id[1]) === '2') return { ok: true, json: async () => ({ interests: [] }) };
    return { ok: true, json: async () => ({ interests: [C('这剧情人物逻辑正常得都有点不正常了', 4331)] }) };
  };
  const subjects = [{ id: '1', title: '兰香如故', rate: '7.5' }, { id: '2', title: '没短评', rate: '' }, { id: '3', title: '未上映', rate: '' }];
  const items = await fetchSubjectsComments(subjects, { rows: 2 }, 5000);
  eq('按 rows 截断', items.length, 2);
  eq('片名进 tag 槽', items[0].tag, '兰香如故');
  eq('短评进 title', items[0].title, '这剧情人物逻辑正常得都有点不正常了');
  eq('评分进 src', items[0].src, '豆瓣 7.5');
  eq('未上映无评分时 src 只写豆瓣', items[1].src, '豆瓣');
  eq('挑不出的片跳过，继续往下找', items[1].tag, '未上映');
  ok(hits.every(h => h.ref && h.ref.indexOf('/subject/' + h.id + '/') > 0), 'interests 的 Referer 必须指到该条目页，否则豆瓣回 400');
  ok(hits.length === 3, '够了 rows 就不再往后打请求：实际 ' + hits.length + ' 次');
}

// ---- fetchSubjects：片单顺序必须确定，跟谁先返回无关 ----
{
  globalThis.fetch = async (u) => {
    const tv = /type=tv/.test(String(u));
    // 故意让后声明的片单先返回：顺序要是跟着网络走，热评每天挑的片子都会飘
    await new Promise(r => setTimeout(r, tv ? 0 : 60));
    return {
      ok: true,
      json: async () => ({ subjects: tv ? [{ id: 't1', title: '剧一', rate: '' }] : [{ id: 'm1', title: '影一', rate: '8.0' }] })
    };
  };
  const s = await fetchSubjects([{ type: 'movie', tag: '热门' }, { type: 'tv', tag: '热门' }], 8);
  eq('按声明顺序而不是返回顺序', s.map(x => x.title).join(','), '影一,剧一');
}

// ---- fetchDouban：关掉不打网、片单空要给可诊断的话 ----
{
  let called = 0;
  globalThis.fetch = async () => { called++; return { ok: true, json: async () => ({ subjects: [] }) }; };
  const off = await fetchDouban({ on: false });
  ok(off.skipped === true && called === 0, 'on:false 时一个请求都不该发');
  const empty = await fetchDouban({ on: true, lists: [{ type: 'movie', tag: '热门' }] });
  eq('片单空要给可诊断的错误', empty.items.length, 0);
  ok(/片单/.test(empty.error || ''), '错误里要说明是片单没取到：' + empty.error);
}
{
  globalThis.fetch = async (u) => {
    if (/search_subjects/.test(String(u))) return { ok: true, json: async () => ({ subjects: [{ id: '9', title: '某片', rate: '9.0' }] }) };
    if (/interests/.test(String(u))) return { ok: true, json: async () => ({ interests: [C('一句够长够赞的犀利短评', 999)] }) };
    return { ok: false, json: async () => ({}) };
  };
  const d = await fetchDouban({ on: true, rows: 1, lists: [{ type: 'movie', tag: '热门' }] });
  eq('正常路径出一条', d.items.length, 1);
  eq('没有 error', d.error, '');
  eq('带上原文链接供触屏点开', d.items[0].url, 'https://movie.douban.com/subject/9/');
}
{
  // interests 全 403（豆瓣限流的典型表现）时不能抛，只能回一条解释
  globalThis.fetch = async (u) => (/search_subjects/.test(String(u))
    ? { ok: true, json: async () => ({ subjects: [{ id: '9', title: '某片', rate: '9.0' }] }) }
    : { ok: false, status: 403, json: async () => ({}) });
  const d = await fetchDouban({ on: true, rows: 2 });
  eq('限流时出 0 条', d.items.length, 0);
  ok(/没挑出/.test(d.error || ''), '要说清是"片单有但没挑出短评"而不是"片单取不到"：' + d.error);
}

console.log('\ndouban: fail=' + fail);
process.exitCode = fail ? 1 : 0;
