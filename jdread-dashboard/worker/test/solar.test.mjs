import { solarTermsForYear } from '../src/solar.js';

// 我确信的若干真实日期（北京时间），用来给实算结果做验收
const EXPECT = {
  2024: { 20240320: '春分', 20240404: '清明', 20240621: '夏至', 20240922: '秋分', 20241221: '冬至' },
  2026: { 20260204: '立春', 20260320: '春分', 20260621: '夏至', 20261008: '寒露', 20261023: '霜降', 20261222: '冬至' }
};

let fail = 0;
for (const y of Object.keys(EXPECT)) {
  const got = solarTermsForYear(Number(y));
  console.log('\n=== ' + y + ' 实算 24 节气 ===');
  console.log(Object.keys(got).sort().map(k => k + ' ' + got[k]).join('\n'));
  for (const [day, name] of Object.entries(EXPECT[y])) {
    const actual = got[Number(day)];
    const ok = actual === name;
    if (!ok) fail++;
    console.log((ok ? 'OK  ' : 'FAIL') + ' ' + day + ' 期望 ' + name + ' 实得 ' + (actual || '无'));
  }
}
console.log('\nfail=' + fail);

// 不置退出码 = 满屏 FAIL 也会被 --test 判成通过
process.exitCode = fail ? 1 : 0;
