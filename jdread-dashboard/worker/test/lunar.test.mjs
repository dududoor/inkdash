import { lunarFor, lunarText, winterSolstice } from '../src/lunar.js';

const DAY = 86400000;

// 农历的"年月日"就是北京时间的日历格。把公历日当 UTC 日期做加减，不掺时区。
function civilAdd(y, m, d, days) {
  const u = new Date(Date.UTC(y, m - 1, d) + days * DAY);
  return [u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate()];
}

// 验收锚点：全部是公开历表可查的日期（北京时间）。
const NEW_YEAR = { 2023: '01-22', 2024: '02-10', 2025: '01-29', 2026: '02-17', 2027: '02-06', 2028: '01-26' };
const ANCHORS = [
  { y: 2026, m: 3, d: 3, month: 1, day: 15, leap: false },   // 元宵
  { y: 2026, m: 6, d: 19, month: 5, day: 5, leap: false },   // 端午
  { y: 2026, m: 9, d: 25, month: 8, day: 15, leap: false },  // 中秋
  { y: 2026, m: 10, d: 18, month: 9, day: 9, leap: false },  // 重阳（万年历核对）
  { y: 2026, m: 10, d: 16, month: 9, day: 7, leap: false },  // 装机当天：万年历为九月初七，mock 上写的"初六"是错的
  { y: 2025, m: 10, d: 6, month: 8, day: 15, leap: false },  // 2025 中秋
  { y: 2025, m: 7, d: 25, month: 6, day: 1, leap: true },    // 2025 闰六月初一（处暑与朔同一天，归新月）
  { y: 2023, m: 3, d: 22, month: 2, day: 1, leap: true },    // 2023 闰二月初一
  { y: 2020, m: 5, d: 23, month: 4, day: 1, leap: true },    // 2020 闰四月初一（四月初一 = 4/23）
  { y: 2020, m: 6, d: 25, month: 5, day: 5, leap: false }    // 2020 端午，跨过闰月后的日序
];

let fail = 0;
function check(label, ok, detail) {
  if (!ok) fail++;
  console.log((ok ? 'OK   ' : 'FAIL ') + label + (ok || !detail ? '' : '  ' + detail));
}

for (const [y, mmdd] of Object.entries(NEW_YEAR)) {
  const [m, d] = mmdd.split('-').map(Number);
  const l = lunarFor(Number(y), m, d);
  check(y + '-' + mmdd + ' 正月初一', !!l && l.month === 1 && l.day === 1 && !l.leap,
    '实得 ' + (l ? l.text : 'null'));
}

for (const a of ANCHORS) {
  const l = lunarFor(a.y, a.m, a.d);
  const ok = !!l && l.month === a.month && l.day === a.day && l.leap === a.leap;
  check(a.y + '-' + a.m + '-' + a.d + ' 期望' + (a.leap ? '闰' : '') + a.month + '月' + a.day,
    ok, '实得 ' + (l ? l.text : 'null'));
}

// 除夕必须是腊月的最后一天。不假定二十九还是三十（连续几年没有年三十是真的），只要求月号和"次日归初一"。
for (const [y, mmdd] of Object.entries(NEW_YEAR)) {
  const [m, d] = mmdd.split('-').map(Number);
  const [py, pm, pd] = civilAdd(Number(y), m, d, -1);
  const l = lunarFor(py, pm, pd);
  check(py + '-' + pm + '-' + pd + ' 除夕是腊月尾', !!l && l.month === 12 && !l.leap && (l.day === 29 || l.day === 30),
    '实得 ' + (l ? l.text : 'null'));
}

// 连续性：日序每天 +1，跨月必须归初一，全年不得倒退或跳格
for (const y of [2023, 2025, 2026, 2027]) {
  let prev = null;
  const broken = [];
  for (let t = Date.UTC(y - 1, 11, 31); t <= Date.UTC(y, 11, 31); t += DAY) {
    const u = new Date(t);
    const l = lunarFor(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate());
    if (!l) { broken.push('null@' + u.toISOString().slice(0, 10)); continue; }
    if (prev) {
      const sameMonth = l.month === prev.month && l.leap === prev.leap;
      const ok = sameMonth ? l.day === prev.day + 1 : l.day === 1;
      if (!ok) broken.push(u.toISOString().slice(0, 10) + ' ' + prev.text + '->' + l.text);
    }
    prev = l;
  }
  check(y + ' 全年日序连续', broken.length === 0, broken.slice(0, 6).join(' | '));
}

// 每个朔望月的长度：从观测到的一个初一到下一个初一，只允许 29 或 30 天
for (const y of [2023, 2026, 2027]) {
  const lens = [];
  let open = null;
  for (let t = Date.UTC(y - 1, 11, 31); t <= Date.UTC(y, 11, 31) + 40 * DAY; t += DAY) {
    const u = new Date(t);
    const l = lunarFor(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate());
    if (!l) continue;
    if (l.day === 1) {
      if (open) lens.push([open.text, (t - open.t) / DAY]);
      open = { text: l.text, t: t };
    }
  }
  const bad = lens.filter(([, n]) => n !== 29 && n !== 30);
  check(y + ' 每月长度 29/30', lens.length >= 12 && bad.length === 0,
    bad.slice(0, 4).map(([k, n]) => k + '=' + n).join(',') + ' 共' + lens.length + '月');
}

for (const y of [2024, 2025, 2026]) {
  console.log('     ' + y + ' 冬至(北京) ' + new Date(winterSolstice(y) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '));
}
console.log('     今天 2026-10-16 ' + lunarText(2026, 10, 16));
console.log('\nfail=' + fail);

// 不置退出码 = 满屏 FAIL 也会被 --test 判成通过
process.exitCode = fail ? 1 : 0;
