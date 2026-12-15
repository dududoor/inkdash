// 把屏上在用的诗句池导出为可读文本库（只读导出，不改 worker/src/poems.js）
// 用法：jdread-dashboard/runtime/node.exe poemlib/tools/export-pool.mjs
import fs from 'node:fs';
import path from 'node:path';
import { POEMS_CURRICULUM, POEMS_RARE } from '../../jdread-dashboard/worker/src/poems.js';

const OUT = 'D:/Qoder/2026-10-16/project/poemlib/pool';
fs.mkdirSync(OUT, { recursive: true });

const pools = [['教材必背', POEMS_CURRICULUM], ['冷门佳作', POEMS_RARE]];
const rows = [];
for (const [pool, arr] of pools) {
  for (const p of arr) rows.push({ pool, a: p.a, t: p.t, l1: p.l1, l2: p.l2, tag: p.tag || [] });
}
fs.writeFileSync(path.join(OUT, '诗句池.json'), JSON.stringify(rows, null, 1), 'utf8');

let txt = '诗句池导出（与 worker/src/poems.js 同源；顺序即数组下标，屏上当天抽句依赖它，勿重排）\n';
for (const [pool, arr] of pools) {
  txt += `\n== ${pool}（${arr.length} 条） ==\n`;
  for (const p of arr) {
    const tag = p.tag && p.tag.length ? `〔${p.tag.join('/')}〕` : '';
    txt += `${p.l1}，${p.l2} —— ${p.a}·${p.t}${tag}\n`;
  }
}
fs.writeFileSync(path.join(OUT, '诗句池.txt'), txt, 'utf8');
console.log('教材', POEMS_CURRICULUM.length, '冷门', POEMS_RARE.length, '合计', rows.length);
