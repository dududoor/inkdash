// 二维码自检：这台 4.4 上解不了码，所以把扫码器要做的检查在服务端测试里先做一遍。
// 结构、掩码、格式/版本 BCH、RS 整除性、字节模式往返全部按 ISO/IEC 18004 独立重推，
// 不复用 src/qr.js 里的 GF 表，避免"表抄错了测试也跟着错"。

import { qrMatrix, versionInfo, ALIGN_CENTERS, utf8Bytes } from '../src/qr.js';

// 这两个也是规范里的常量，测试里另抄一份，和实现互为对照
const LEVEL_BITS = { L: 1, M: 0, Q: 3, H: 2 };
const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
  (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0,
  (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0,
];

// 官方 32 条格式信息串（ISO/IEC 18004，MSB 在前）：作为独立基准硬编码在此，
// 和实现各算各的，防止两边同时抄错同一张表。
const FORMAT_STR = {
  L: ['111011111000100', '111001011110011', '111110110101010', '111100010011101',
      '110011000101111', '110001100011000', '110110001000001', '110100101110110'],
  M: ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
      '100010111111001', '100000011001110', '100111110010111', '100101010100000'],
  Q: ['011010101011111', '011000001101000', '011111100110001', '011101000000110',
      '010010010110100', '010000110000011', '010111011011010', '010101111101101'],
  H: ['001011010001001', '001001110111110', '001110011100111', '001100111010000',
      '000011101100010', '000001001010101', '000110100001100', '000100000111011'],
};

let fails = 0;
function check(cond, name) {
  if (!cond) { fails++; console.log('  FAIL ' + name); }
}

// ---- GF(256)，本原多项式 0x11D（规范 9.3 节）
const EXP = new Uint8Array(512);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const LOG = new Uint8Array(256);
for (let i = 0; i < 255; i++) LOG[EXP[i]] = i;
function gmul(a, b) { return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]; }
function gpow(e, n) { return EXP[(LOG[e] * n) % 255]; }

// 多项式模 gen：bits 从高次到低次
function modPoly(bits, gen, genDeg) {
  let r = 0;
  for (const b of bits) {
    r = ((r << 1) | b) & ((1 << (genDeg + 1)) - 1);
    if (r & (1 << genDeg)) r ^= gen;
  }
  return r;
}

// 各版本数据区末尾补零的位数（ISO 18004 表 9），几何反推要用它对齐整字节
// 写成区间而不是 41 个数字：手抄这种表最容易在区间边界错一格
const REMAINDER_BITS = (() => {
  const r = new Array(41).fill(0); // v1 无补零；v7..13、v35..40 也是 0
  const put = (lo, hi, n) => { for (let v = lo; v <= hi; v++) r[v] = n; };
  put(2, 6, 7);
  put(14, 20, 3);
  put(21, 27, 4);
  put(28, 34, 3);
  return r;
})();

// ---- 功能图形占位：从规范自己铺一遍，数据区 = 没被占的格子
function functionMap(version) {
  const size = version * 4 + 17;
  const fn = new Uint8Array(size * size);
  const put = (r, c) => { if (r >= 0 && c >= 0 && r < size && c < size) fn[r * size + c] = 1; };
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) put(r0 + dr, c0 + dc);
  }
  for (let i = 0; i < size; i++) { put(6, i); put(i, 6); }
  for (const r of (ALIGN_CENTERS[version] || [])) for (const c of (ALIGN_CENTERS[version] || [])) {
    if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) put(r + dr, c + dc);
  }
  for (let i = 0; i < 9; i++) { put(i, 8); put(8, i); }
  // 另一份格式信息只占行列各 8 格（含那个固定暗模块），第 9 格是数据区
  for (let i = 0; i < 8; i++) { put(size - 1 - i, 8); put(8, size - 1 - i); }
  if (version >= 7) {
    for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) {
      put(i, size - 11 + j);
      put(size - 11 + j, i);
    }
  }
  return fn;
}

// 格式信息 15 位在第 i 位时的落点：a 挨左上定位图形，b 拆在右上/左下两处
function formatSlots(size) {
  const out = [];
  for (let i = 0; i < 15; i++) {
    const a = i < 6 ? [i, 8] : (i === 6 ? [7, 8] : (i === 7 ? [8, 8] : (i === 8 ? [8, 7] : [8, 14 - i])));
    const b = i < 8 ? [8, size - 1 - i] : [size - 15 + i, 8];
    out.push([a, b]);
  }
  return out;
}

// ---- 成品矩阵反解回码字流
function decodeMatrix(q, level) {
  const { size, version, mask, modules } = q;
  const fn = functionMap(version);
  const info = versionInfo(version, level);
  const at = (r, c) => modules[r * size + c];

  // 1) 定位图形
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    let good = true;
    // 7x7 本体 + 一圈全浅的分隔图形，越界的部分跳过
    for (let dr = -1; dr <= 7 && good; dr++) for (let dc = -1; dc <= 7; dc++) {
      const r = r0 + dr, c = c0 + dc;
      if (r < 0 || c < 0 || r >= size || c >= size) continue;
      const in7 = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const ring = in7 && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
      const core = in7 && dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      if (at(r, c) !== (ring || core ? 1 : 0)) { good = false; break; }
    }
    check(good, `v${version}${level} 定位图形 (${r0},${c0}) 形状不对`);
  }
  // 2) 时序图形与固定暗模块
  let timing = true;
  for (let i = 8; i < size - 8; i++) {
    if (at(6, i) !== (i % 2 === 0 ? 1 : 0) || at(i, 6) !== (i % 2 === 0 ? 1 : 0)) timing = false;
  }
  check(timing, `v${version}${level} 时序图形不对`);
  check(at(size - 8, 8) === 1, `v${version}${level} 固定暗模块缺失`);
  // 3) 校正图形（v>=2）：4-1-4 环 + 实心点
  if (version >= 2) {
    let algn = true;
    for (const r of ALIGN_CENTERS[version]) for (const c of ALIGN_CENTERS[version]) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
        if (at(r + dr, c + dc) !== (Math.max(Math.abs(dr), Math.abs(dc)) === 1 ? 0 : 1)) algn = false;
      }
    }
    check(algn, `v${version}${level} 校正图形不对`);
  }

  // 4) 格式信息：两拷贝一致、撤掩码后是 (15,5) 倍式、等级与掩码位对得上
  const slots = formatSlots(size);
  let f1 = 0, f2 = 0;
  for (let i = 0; i < 15; i++) {
    f1 |= at(slots[i][0][0], slots[i][0][1]) << i;
    f2 |= at(slots[i][1][0], slots[i][1][1]) << i;
  }
  check(f1 === f2, `v${version}${level} 格式信息两份拷贝不一致`);
  const fmt = f1 ^ 0x5412;
  const fmtBits = [];
  for (let i = 14; i >= 0; i--) fmtBits.push((fmt >> i) & 1);
  check(modPoly(fmtBits, 0x537, 10) === 0, `v${version}${level} 格式信息不是合法 BCH 码字`);
  check((fmt >> 10) === ((LEVEL_BITS[level] << 3) | mask), `v${version}${level} 格式信息里的等级/掩码位与实现不符`);

  // 再和硬编码官方 32 串逐位对死：上面只保证“合法 BCH + 等级/掩码位对”，
  // 这一步排掉“像 BCH 却不在官方表内”的漏网拷贝。
  check(f1 === parseInt(FORMAT_STR[level][mask], 2),
    `v${version}${level} 格式位 ${f1.toString(2).padStart(15,'0')} 与官方串 ${FORMAT_STR[level][mask]} 不符`);
  // 5) 版本信息（v>=7）：两拷贝互为转置、是 (18,6) 倍式、能解回版本号
  // 落点是按 bit 序号 i（0=最低位）铺的，所以读出来要先还原成数值，再从高次到低次喂给 BCH
  if (version >= 7) {
    const read = (transpose) => {
      let val = 0;
      for (let k = 0; k < 18; k++) {
        const row = transpose ? (size - 11 + k % 3) : Math.floor(k / 3);
        const col = transpose ? Math.floor(k / 3) : (size - 11 + k % 3);
        val |= at(row, col) << k;
      }
      return val;
    };
    const p = read(false), t = read(true);
    check(p === t, `v${version}${level} 版本信息两份拷贝不一致`);
    const hiFirst = [];
    for (let k = 17; k >= 0; k--) hiFirst.push((p >> k) & 1);
    check(modPoly(hiFirst, 0x1F25, 12) === 0, `v${version}${level} 版本信息不是合法 BCH 码字`);
    check((p >> 12) === version, `v${version}${level} 版本信息解出的版本号是 ${p >> 12}`);
  }

  // 6) 几何可用格数必须正好铺满表里的码字 + 补零位
  let dataModules = 0;
  for (let i = 0; i < fn.length; i++) if (!fn[i]) dataModules++;
  check(dataModules === info.total * 8 + REMAINDER_BITS[version],
    `v${version}${level} 数据模块数 ${dataModules} 与码字表不符`);

  // 7) 反 Z 字收位 -> 撤掩码 -> 去交织
  const mk = MASKS[mask];
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (fn[r * size + c]) continue;
        bits.push(mk(r, c) ? at(r, c) ^ 1 : at(r, c));
      }
    }
  }
  check(bits.length === dataModules, `v${version}${level} 收到的位数 ${bits.length} != 数据模块数 ${dataModules}`);
  const cw = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let x = 0;
    for (let j = 0; j < 8; j++) x = (x << 1) | bits[i + j];
    cw.push(x);
  }
  const lens = [];
  for (const [n, dlen] of info.groups) for (let i = 0; i < n; i++) lens.push(dlen);
  // 交织是"轮转"而不是"整块连着排"：先各块第 1 个数据码字、再各块第 2 个……
  // 短块（两组长短不同时）轮到它的位置直接跳过；EC 段同样轮转。
  const parts = lens.map(() => ({ data: [], ec: [] }));
  const maxD = lens.reduce((a, b) => Math.max(a, b), 0);
  let off = 0;
  for (let i = 0; i < maxD; i++) {
    for (let k = 0; k < lens.length; k++) if (i < lens[k]) parts[k].data.push(cw[off++]);
  }
  for (let i = 0; i < info.ecPerBlock; i++) for (const part of parts) part.ec.push(cw[off++]);

  // 8) RS 判据：整块码字多项式在每个根 α^0..α^(ec-1) 上取值为 0
  let bad = 0;
  for (const part of parts) {
    const word = part.data.concat(part.ec);
    for (let i = 0; i < part.ec.length; i++) {
      let s = 0;
      for (const b of word) s = gmul(s, gpow(2, i)) ^ b;
      if (s !== 0) bad++;
    }
  }
  check(off === cw.length, `v${version}${level} 去交织没吃满码字流：用到 ${off}，共 ${cw.length}`);
  check(bad === 0, `v${version}${level} 有 ${bad} 处 RS 校验和不符，码流不可解`);
  check(parts.length === info.blocks, `v${version}${level} 分块数 ${parts.length} != 表里的 ${info.blocks}`);

  const flat = [];
  for (const part of parts) flat.push(...part.data);
  return { info, flat };
}

// ---- 从码字流头部解出模式位、长度位和原文
function payloadOf(flat, version) {
  const bits = [];
  for (const b of flat) for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  let at = 0;
  const take = (n) => { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | bits[at++]; return v; };
  const mode = take(4);
  const len = take(version <= 9 ? 8 : 16);
  const out = [];
  for (let i = 0; i < len; i++) out.push(take(8));
  return { mode, len, out };
}

const URLS = [
  'http://192.168.1.8:8080/',
  'https://inkdash.muse.example.workers.dev/admin?token=abcdef123456',
  'http://192.0.2.10:8787/api/config',
  'https://example.com/a-path-that-pushes-the-version-up/?q=1&r=2&s=3&t=4&u=5&v=6&w=7&x=8',
  'http://localhost:8787/' + 'x'.repeat(150),
];

for (const u of URLS) {
  const q = qrMatrix(u, { level: 'M' });
  const bytes = Array.from(utf8Bytes(u));
  const { info, flat } = decodeMatrix(q, 'M');
  check(q.size === q.version * 4 + 17, `尺寸 ${q.size} 与版本 ${q.version} 不符`);
  check(q.modules.length === q.size * q.size, 'modules 不是 size*size 的扁平数组');
  const got = payloadOf(flat, q.version);
  check(got.mode === 4, `模式位应为字节模式(4)，实得 ${got.mode}`);
  check(got.len === bytes.length, `长度位 ${got.len} != 实际字节数 ${bytes.length}`);
  check(got.out.join(',') === bytes.join(','), `往返原文不一致：${u.slice(0, 30)}`);
  check(info.data * 8 >= 4 + (q.version <= 9 ? 8 : 16) + bytes.length * 8, '选出的版本容量不足');
  if (q.version > 1) {
    const prev = versionInfo(q.version - 1, 'M');
    check(prev.data * 8 < 4 + (q.version - 1 <= 9 ? 8 : 16) + bytes.length * 8,
      `v${q.version} 不是最小可用版本，v${q.version - 1} 就装得下`);
  }
}

for (const level of ['L', 'M', 'Q', 'H']) {
  const u = 'https://inkdash.example.com/admin';
  const q = qrMatrix(u, { level });
  const { flat } = decodeMatrix(q, level);
  const got = payloadOf(flat, q.version);
  check(got.out.join(',') === Array.from(utf8Bytes(u)).join(','), `${level} 档往返失败`);
}

// 只测几条 URL 的话，v>=7 的版本信息、多块轮转交织、两个组不等长的短块跳过
// 这些分支根本不会被走到，所以这里按版本表逐格造一条边界载荷。
for (let v = 2; v <= 40; v++) {
  for (const level of ['L', 'M', 'Q', 'H']) {
    const prev = versionInfo(v - 1, level);
    const ccPrev = v - 1 <= 9 ? 8 : 16;
    const capPrev = Math.floor((prev.data * 8 - 4 - ccPrev) / 8);
    const text = 'q'.repeat(capPrev + 1);
    const q = qrMatrix(text, { level });
    check(q.version === v, `v${v}${level} 应选到本版本，实得 v${q.version}`);
    const { flat } = decodeMatrix(q, level);
    const got = payloadOf(flat, q.version);
    check(got.mode === 4 && got.len === capPrev + 1 &&
      got.out.join(',') === utf8Bytes(text).join(','), `v${v}${level} 往返失败`);
  }
}

// 上面的不变式只能保证"每块 EC × 块数 + 数据 = 总码字"这一层，块怎么切它管不着
// （2 块×24 和 4 块×12 的总和一样，但扫出来是废码）。v1..10 覆盖设备实际会选到的
// 版本，这里抄一份 ISO 18004 表 11 的公开值逐格对死。
const GOLDEN = {
  L: [[7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0], [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0], [30, 2, 116, 0, 0], [18, 2, 68, 2, 69]],
  M: [[10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44]],
  Q: [[13, 1, 13, 0, 0], [22, 1, 22, 0, 0], [18, 2, 17, 0, 0], [26, 2, 24, 0, 0], [18, 2, 15, 2, 16],
    [24, 4, 19, 0, 0], [18, 2, 14, 4, 15], [22, 4, 18, 2, 19], [20, 4, 16, 4, 17], [24, 6, 19, 2, 20]],
  H: [[17, 1, 9, 0, 0], [28, 1, 16, 0, 0], [22, 2, 13, 0, 0], [16, 4, 9, 0, 0], [22, 2, 11, 2, 12],
    [28, 4, 15, 0, 0], [26, 4, 13, 1, 14], [26, 4, 14, 2, 15], [24, 4, 12, 4, 13], [28, 6, 15, 2, 16]],
};
for (const level of ['L', 'M', 'Q', 'H']) {
  for (let v = 1; v <= 10; v++) {
    const g = GOLDEN[level][v - 1], i = versionInfo(v, level);
    const e = i.groups;
    const flat = [i.ecPerBlock, e[0][0], e[0][1], e[1][0], e[1][1]];
    check(flat.join(',') === g.join(','), `v${v}${level} 块结构 ${flat.join(',')} != 官方 ${g.join(',')}`);
  }
}

for (let v = 1; v <= 40; v++) {
  const fn = functionMap(v);
  let dataModules = 0;
  for (let i = 0; i < fn.length; i++) if (!fn[i]) dataModules++;
  const slots = Math.floor(dataModules / 8);
  for (const level of ['L', 'M', 'Q', 'H']) {
    const info = versionInfo(v, level);
    check(info.total === slots, `v${v}${level} 表内总码字 ${info.total} != 几何可用 ${slots}`);
    check(info.data === slots - info.blocks * info.ecPerBlock, `v${v}${level} 数据/纠错切分不闭合`);
  }
}

const one = qrMatrix('8', { level: 'M' });
check(one.version === 1, `单字符应落 v1，实得 v${one.version}`);
check(one.size === 21, `v1 尺寸应为 21，实得 ${one.size}`);
decodeMatrix(one, 'M');
let threw = 0;
try { qrMatrix('y'.repeat(4000), { level: 'M' }); } catch (e) { threw++; }
check(threw === 1, '超出 v40 容量应抛错');
threw = 0;
try { qrMatrix('http://a/', { level: 'X' }); } catch (e) { threw++; }
check(threw === 1, '未知纠错等级应抛错');

const a = qrMatrix('http://192.168.1.8:8080/', { level: 'M' });
const b = qrMatrix('http://192.168.1.8:8080/', { level: 'M' });
check(JSON.stringify(a) === JSON.stringify(b), '同一 URL 两次生成不一致，band hash 会天天变脏');

// 成功静默；失败才打印，方便 CI 只看退出码，本地排查时也能立刻看到坏在哪。
if (fails) console.log('qr: FAIL=' + fails);
process.exitCode = fails ? 1 : 0;
