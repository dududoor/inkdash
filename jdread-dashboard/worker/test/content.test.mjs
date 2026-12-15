import { dailyContent, dailyPoems, POEMS } from '../src/content.js';
import { solarTermsForYear, cnDateParts } from '../src/solar.js';

function J(x) { return JSON.stringify(x); }
let fail = 0;
function eq(name, a, b, wantEqual) {
  const same = J(a) === J(b);
  const ok = same === wantEqual;
  if (!ok) fail++;
  console.log((ok ? 'OK   ' : 'FAIL ') + name + ' -> ' + (same ? '相同' : '不同'));
}

// 1) 同一天重复计算必须完全一致（脏区判定的前提）
const d = 20261016;
eq('同日内容稳定', dailyContent(d, null, '', 6), dailyContent(d, null, '', 6), true);
eq('同日候选句稳定', dailyPoems(d, null, '', 6), dailyPoems(d, null, '', 6), true);

// 2) 跨天必须变（否则屏幕永远不动）
eq('跨日内容变化', dailyContent(d, null, '', 6), dailyContent(20261017, null, '', 6), false);

// 3) 候选句：凑满请求数、首句仍是主推句、内部不重复
const ps = dailyPoems(d, null, '', 6);
const uniq = new Set(ps.map(p => p.line1));
let poemOk = ps.length === 6 && uniq.size === 6 && ps[0].line1 === dailyContent(d, null, '', 1).poem.line1;
console.log((poemOk ? 'OK   ' : 'FAIL ') + '候选句 6 首、不重复、首句即主推句（实得 ' + ps.length + '）');
if (!poemOk) fail++;
// 请求数超过诗集容量时不能越界，也不能给空
const many = dailyPoems(d, null, '', 99);
if (many.length < 1 || many.length > 8) { fail++; console.log('FAIL 候选句上限失控: ' + many.length); }
else console.log('OK   请求 99 首被夹到 ' + many.length + ' 首');

// 4) 节日优先级：中秋当天必须从 tagged=中秋 的句子里抽。
// 原来这里钉死「但愿人长久」那一句，是因为当时中秋只有它一条；池子扩到几百首之后
// 专属句有十几条，抽签结果本来就该变，钉死任何一句都是假断言。真正不能退让的是
// "抽中的必须是 tagged 句"，所以改成查这句自己的 tag。
const mid = dailyContent(20260925, null, '中秋', 6);
const midEntry = POEMS.find(p => p.line1 === mid.poem.line1 && p.line2 === mid.poem.line2)
  || POEMS.find(p => p.l1 === mid.poem.line1 && p.l2 === mid.poem.line2);
const midHit = !!midEntry && (midEntry.tag || []).includes('中秋');
console.log('   中秋句: ' + mid.poem.line1 + ' / ' + mid.poem.line2
    + '（tag=' + (midEntry ? midEntry.tag.join(',') : '池外') + '）');
if (!midHit) { fail++; console.log('FAIL 节日未命中 tagged 池'); }
else console.log('OK   节日命中专属诗句池');

// 5) 节气日：寒露
const hl = dailyContent(20261008, '寒露', '', 6);
console.log('   寒露句: ' + hl.poem.line1 + ' / ' + hl.poem.line2);

// 6) 日期部分解析（北京时间）
const parts = cnDateParts(Date.UTC(2026, 9, 16, 16, 30)); // UTC16:30 = 北京 00:30 次日
console.log('   UTC 10-16 16:30 -> 北京 key=' + parts.key + ' wk=' + parts.wk);
if (parts.key !== 20261017) { fail++; console.log('FAIL 跨日时区错'); } else console.log('OK   北京时区跨日正确');

// 7) 节气表在运行年份覆盖 24 个
for (const y of [2026, 2027]) {
  const n = Object.keys(solarTermsForYear(y)).length;
  console.log((n === 24 ? 'OK   ' : 'FAIL ') + y + ' 年节气数=' + n);
  if (n !== 24) fail++;
}

console.log('\nfail=' + fail);
// 只打印不置退出码的话，`--test` 会把满屏 FAIL 判成 ✔ —— 上一轮扩池就是这么漏掉断言的
process.exitCode = fail ? 1 : 0;
