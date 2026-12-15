// 诗词库清点：逐集合统计篇数/作者数/体积，产出 poemlib/inventory.json
// 用法：jdread-dashboard/runtime/node.exe poemlib/tools/count.mjs
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'D:/Qoder/2026-10-16/project/poemlib/corpus/chinese-poetry';
const OUT = 'D:/Qoder/2026-10-16/project/poemlib/inventory.json';

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const list = (dir, re) => fs.readdirSync(dir).filter((f) => re.test(f)).sort();
const dirBytes = (p) => {
  let n = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    n += e.isDirectory() ? dirBytes(f) : fs.statSync(f).size;
  }
  return n;
};
const mb = (b) => Math.round(b / 1048576 * 10) / 10;

function countSharded(dir, re) {
  let works = 0, paragraphs = 0;
  const authors = new Set();
  for (const f of list(dir, re)) {
    const arr = readJSON(path.join(dir, f));
    for (const w of arr) {
      works++;
      paragraphs += (w.paragraphs || []).length;
      if (w.author) authors.add(w.author);
    }
  }
  return { works, paragraphs, authors: authors.size };
}

const inv = { generated: new Date().toISOString(), root: ROOT, collections: [] };
const push = (o) => { inv.collections.push(o); console.log(`${o.name}: ${o.works ?? '-'} 篇 / ${o.authors ?? '-'} 作者 / ${o.bytesMB} MB`); };

// 全唐诗 + 全宋诗（json/ 分片）
{
  const d = path.join(ROOT, 'json');
  const tang = countSharded(d, /^poet\.tang\.\d+\.json$/);
  const song = countSharded(d, /^poet\.song\.\d+\.json$/);
  const bytes = dirBytes(d);
  const tangAuthorIndex = readJSON(path.join(d, 'authors.tang.json')).length;
  const songAuthorIndex = readJSON(path.join(d, 'authors.song.json')).length;
  push({ name: '全唐诗', era: '唐（含五代前）', ...tang, authorIndex: tangAuthorIndex, format: '简体 JSON 分片 poet.tang.*.json', bytesMB: mb(bytes * tang.works / (tang.works + song.works)) });
  push({ name: '全宋诗', era: '宋', ...song, authorIndex: songAuthorIndex, format: '简体 JSON 分片 poet.song.*.json', bytesMB: mb(bytes * song.works / (tang.works + song.works)) });
}
// 宋诗声谱（strains/ 平仄标注，按 id 对齐全宋诗，不是文本库）
{
  const d = path.join(ROOT, 'strains', 'json');
  let lines = 0, works = 0;
  for (const f of list(d, /^poet\.song\.\d+\.json$/)) {
    for (const w of readJSON(path.join(d, f))) { works++; lines += (w.strains || []).length; }
  }
  push({ name: '宋诗声谱', era: '宋', works, paragraphs: lines, authors: '-', note: 'strains/ 是每首全宋诗的平仄谱(含○？残字)，按 id 对齐正文，校验工具不用它', format: 'JSON 分片 strains/json', bytesMB: mb(dirBytes(d)) });
}
// 宋词
{
  const d = path.join(ROOT, 'ci');
  const s = countSharded(d, /^ci\.song\.\d+\.json$/);
  push({ name: '宋词', era: '宋', ...s, authorIndex: readJSON(path.join(d, 'author.song.json')).length, format: '简体 JSON 分片 ci.song.*.json（另有 ci.db）', bytesMB: mb(dirBytes(d)) });
}
// 元曲
{
  const f = path.join(ROOT, 'yuanqu', 'yuanqu.json');
  const arr = readJSON(f);
  const authors = new Set(arr.map((x) => x.author));
  push({ name: '元曲', era: '元', works: arr.length, paragraphs: arr.reduce((n, x) => n + (x.paragraphs || []).length, 0), authors: authors.size, format: '简体 JSON 单文件', bytesMB: mb(dirBytes(path.join(ROOT, 'yuanqu'))) });
}
// 五代词：花间集 + 南唐二主
{
  const h = path.join(ROOT, 'wudai', 'huajianji');
  let works = 0;
  for (const f of list(h, /^huajianji-\d+-juan\.json$/)) works += readJSON(path.join(h, f)).length;
  push({ name: '花间集', era: '五代', works, authors: '-', format: '繁体 JSON 按卷', bytesMB: mb(dirBytes(h)) });
  const nt = readJSON(path.join(ROOT, 'wudai', 'nantang', 'poetrys.json'));
  push({ name: '南唐二主词', era: '五代', works: nt.length, authors: 2, format: '繁体 JSON 单文件', bytesMB: mb(dirBytes(path.join(ROOT, 'wudai', 'nantang'))) });
}
// 蒙学 13 种
{
  const d = path.join(ROOT, 'mengxue');
  const books = list(d, /\.json$/).map((f) => {
    const j = readJSON(path.join(d, f));
    return { file: f, title: j.title || f, paragraphs: (j.paragraphs || []).length };
  });
  push({ name: '蒙学', era: '南北朝—清', works: books.length, books, format: '繁体 JSON 每书一文件', bytesMB: mb(dirBytes(d)) });
}
// 诗经 / 论语 / 四书 / 曹操集 / 幽梦影
{
  const sj = readJSON(path.join(ROOT, 'shijing', 'shijing.json'));
  push({ name: '诗经', era: '先秦', works: sj.length, authors: '-', format: '简体 JSON 单文件', bytesMB: mb(dirBytes(path.join(ROOT, 'shijing'))) });
  const ly = readJSON(path.join(ROOT, 'lunyu', 'lunyu.json'));
  push({ name: '论语', era: '先秦', works: ly.length, paragraphs: ly.reduce((n, c) => n + c.paragraphs.length, 0), authors: '-', format: '简体 JSON 单文件(按章)', bytesMB: mb(dirBytes(path.join(ROOT, 'lunyu'))) });
  const ss = path.join(ROOT, 'sishuwujing');
  push({ name: '四书(选)', era: '先秦—宋', works: list(ss, /\.json$/).length, books: list(ss, /\.json$/), format: '繁体 JSON（大学/中庸/孟子）', bytesMB: mb(dirBytes(ss)) });
  const cc = readJSON(path.join(ROOT, 'caocaoshiji', 'caocao.json'));
  push({ name: '曹操诗集', era: '汉魏', works: cc.length, authors: 1, format: '简体 JSON 单文件', bytesMB: mb(dirBytes(path.join(ROOT, 'caocaoshiji'))) });
  const ym = readJSON(path.join(ROOT, 'youmengying', 'youmengying.json'));
  push({ name: '幽梦影', era: '清', works: ym.length, authors: 1, format: '简体 JSON 单文件(格言+评点)', bytesMB: mb(dirBytes(path.join(ROOT, 'youmengying'))) });
}
// rank 只登记不清点
push({ name: '诗人/词人排行数据', era: '唐宋', note: 'rank/ 66MB，是评分排行附属数据(server.js)，不是文本库，校验工具不读它', bytesMB: mb(dirBytes(path.join(ROOT, 'rank'))) });

fs.writeFileSync(OUT, JSON.stringify(inv, null, 2), 'utf8');
console.log('written', OUT);
