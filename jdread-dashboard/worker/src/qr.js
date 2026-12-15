// 设备端是 Android 4.4，塞不进任何 QR 库，所以编码全在 worker 完成，设备只按 modules 铺方块。
// 只做字节模式：URL 和中文都能覆盖。数字/字母模式省的是位数，多出来的是整套位打包规则，
// 对这个项目的码量（十几到二十几版）错误面远大于收益，选简单。
// 只依赖 ES 标准库：不用 Buffer/TextEncoder/fs，设备侧 worker 与本地 node 跑同一份代码。

const LEVEL_BITS = { L: 1, M: 0, Q: 3, H: 2 }; // 格式信息里的两 bit 标识，顺序不是字母序

// ISO/IEC 18004 块结构表：[每块 EC 码字, 组1 块数, 组1 每块数据码字, 组2 块数, 组2 每块数据码字]
// 这张表是经典的抄错重灾区，验收不变式见 test/qr.test.mjs：
//   1) 同版本四个 level 的 (数据+EC) 总数必须相等，且等于几何法算出的可用码字数；
//   2) 每 level 最大字节容量必须等于公开字符容量表。
const BLOCKS = {
  L: [
    [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0], [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0], [30, 2, 116, 0, 0], [18, 2, 68, 2, 69],
    [20, 4, 81, 0, 0], [24, 2, 92, 2, 93], [26, 4, 107, 0, 0], [30, 3, 115, 1, 116], [22, 5, 87, 1, 88],
    [24, 5, 98, 1, 99], [28, 1, 107, 5, 108], [30, 5, 120, 1, 121], [28, 3, 113, 4, 114], [28, 3, 107, 5, 108],
    [28, 4, 116, 4, 117], [28, 2, 111, 7, 112], [30, 4, 121, 5, 122], [30, 6, 117, 4, 118], [26, 8, 106, 4, 107],
    [28, 10, 114, 2, 115], [30, 8, 122, 4, 123], [30, 3, 117, 10, 118], [30, 7, 116, 7, 117], [30, 5, 115, 10, 116],
    [30, 13, 115, 3, 116], [30, 17, 115, 0, 0], [30, 17, 115, 1, 116], [30, 13, 115, 6, 116], [30, 12, 121, 7, 122],
    [30, 6, 121, 14, 122], [30, 17, 122, 4, 123], [30, 4, 122, 18, 123], [30, 20, 117, 4, 118], [30, 19, 118, 6, 119]
  ],
  M: [
    [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
    [30, 1, 50, 4, 51], [22, 6, 36, 2, 37], [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42],
    [28, 7, 45, 3, 46], [28, 10, 46, 1, 47], [26, 9, 43, 4, 44], [26, 3, 44, 11, 45], [26, 3, 41, 13, 42],
    [26, 17, 42, 0, 0], [28, 17, 46, 0, 0], [28, 4, 47, 14, 48], [28, 6, 45, 14, 46], [28, 8, 47, 13, 48],
    [28, 19, 46, 4, 47], [28, 22, 45, 3, 46], [28, 3, 45, 23, 46], [28, 21, 45, 7, 46], [28, 19, 47, 10, 48],
    [28, 2, 46, 29, 47], [28, 10, 46, 23, 47], [28, 14, 46, 21, 47], [28, 14, 46, 23, 47], [28, 12, 47, 26, 48],
    [28, 6, 47, 34, 48], [28, 29, 46, 14, 47], [28, 13, 46, 32, 47], [28, 40, 47, 7, 48], [28, 18, 47, 31, 48]
  ],
  Q: [
    [13, 1, 13, 0, 0], [22, 1, 22, 0, 0], [18, 2, 17, 0, 0], [26, 2, 24, 0, 0], [18, 2, 15, 2, 16],
    [24, 4, 19, 0, 0], [18, 2, 14, 4, 15], [22, 4, 18, 2, 19], [20, 4, 16, 4, 17], [24, 6, 19, 2, 20],
    [28, 4, 22, 4, 23], [26, 4, 20, 6, 21], [24, 8, 20, 4, 21], [20, 11, 16, 5, 17], [30, 5, 24, 7, 25],
    [24, 15, 19, 2, 20], [28, 1, 22, 15, 23], [28, 17, 22, 1, 23], [26, 17, 21, 4, 22], [30, 15, 24, 5, 25],
    [28, 17, 22, 6, 23], [30, 7, 24, 16, 25], [30, 11, 24, 14, 25], [30, 11, 24, 16, 25], [30, 7, 24, 22, 25],
    [28, 28, 22, 6, 23], [30, 8, 23, 26, 24], [30, 4, 24, 31, 25], [30, 1, 23, 37, 24], [30, 15, 24, 25, 25],
    [30, 42, 24, 1, 25], [30, 10, 24, 35, 25], [30, 29, 24, 19, 25], [30, 44, 24, 7, 25], [30, 39, 24, 14, 25],
    [30, 46, 24, 10, 25], [30, 49, 24, 10, 25], [30, 48, 24, 14, 25], [30, 43, 24, 22, 25], [30, 34, 24, 34, 25]
  ],
  H: [
    [17, 1, 9, 0, 0], [28, 1, 16, 0, 0], [22, 2, 13, 0, 0], [16, 4, 9, 0, 0], [22, 2, 11, 2, 12],
    [28, 4, 15, 0, 0], [26, 4, 13, 1, 14], [26, 4, 14, 2, 15], [24, 4, 12, 4, 13], [28, 6, 15, 2, 16],
    [24, 3, 12, 8, 13], [28, 7, 14, 4, 15], [22, 12, 11, 4, 12], [24, 11, 12, 5, 13], [24, 11, 12, 7, 13],
    [30, 3, 15, 13, 16], [28, 2, 14, 17, 15], [28, 2, 14, 19, 15], [26, 9, 13, 16, 14], [28, 15, 15, 10, 16],
    [30, 19, 16, 6, 17], [24, 34, 13, 0, 0], [30, 16, 15, 14, 16], [30, 30, 16, 2, 17], [30, 22, 15, 13, 16],
    [30, 33, 16, 4, 17], [30, 12, 15, 28, 16], [30, 11, 15, 31, 16], [30, 19, 15, 26, 16], [30, 23, 15, 25, 16],
    [30, 23, 15, 28, 16], [30, 19, 15, 35, 16], [30, 11, 15, 46, 16], [30, 59, 16, 1, 17], [30, 22, 15, 41, 16],
    [30, 2, 15, 64, 16], [30, 24, 15, 46, 16], [30, 42, 15, 32, 16], [30, 10, 15, 67, 16], [30, 20, 15, 61, 16]
  ]
};

// v2..40 对齐图案中心坐标（首 6，末 4v+10）。索引 0/1 占位不用。
export const ALIGN_CENTERS = [
  [], [],
  [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82],
  [6, 30, 58, 86], [6, 34, 62, 90],
  [6, 28, 50, 72, 94], [6, 26, 50, 74, 98], [6, 30, 54, 78, 102], [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110], [6, 30, 58, 86, 114], [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166], [6, 30, 58, 86, 114, 142, 170]
];

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
  (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0,
  (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0
];

// 手写 UTF-8，不假设运行时带 TextEncoder（便携且可测）
export function utf8Bytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) { cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); i++; }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

// GF(256)，本原多项式 0x11D
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) { return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]; }

// g(x)=Π(x−α^i)，返回高次项以下系数：gen[j] 对应 x^(deg−1−j)
function rsGenerator(deg) {
  let co = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(co.length + 1).fill(0);
    for (let j = 0; j < co.length; j++) {
      next[j] ^= co[j];
      next[j + 1] ^= gfMul(co[j], EXP[i]);
    }
    co = next;
  }
  return co.slice(1);
}

// 消息多项式除以 g(x) 的余式（导出仅供测试用另一套实现交叉核对）
export function rsEncodeBlock(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j], factor);
  }
  return Array.from(rem);
}

// 版本 1..40、level 'L'|'M'|'Q'|'H' 的码字结构（导出供测试核对官方表）
export function versionInfo(version, level) {
  const e = BLOCKS[level][version - 1];
  const data = e[1] * e[2] + e[3] * e[4];
  const blocks = e[1] + e[3];
  return {
    version, level, size: version * 4 + 17, data, blocks,
    ecPerBlock: e[0], total: data + blocks * e[0],
    groups: [[e[1], e[2]], [e[3], e[4]]]
  };
}

function ccBits(version) { return version <= 9 ? 8 : 16; }

// BCH(15,5)，生成 0x537，再异或固定掩码 0x5412（掩码是规范规定，防止全 0/全 1 误读）
function formatBits(level, mask) {
  const data = (LEVEL_BITS[level] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

// BCH(18,6)，生成 0x1F25，v7 起才有
function versionBits(v) {
  let rem = v;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
  return (v << 12) | rem;
}

// 四条罚分（ISO 19.4.4）。深浅比在整 5% 边界处规范没写清舍入方向，两处实现统一取 floor
function penalty(m, size) {
  let sum = 0;
  const line = new Uint8Array(size);
  const runs = () => {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) { run++; continue; }
      if (run >= 5) sum += run - 2;
      run = 1;
    }
  };
  // 规则 3 用 1:1:3:1:1 前后带 4 个浅模块的 11 模块窗口
  const PA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const PB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const windows = () => {
    for (let i = 0; i + 11 <= size; i++) {
      let a = true, b = true;
      for (let j = 0; j < 11; j++) {
        if (line[i + j] !== PA[j]) a = false;
        if (line[i + j] !== PB[j]) b = false;
      }
      if (a) sum += 40;
      if (b) sum += 40;
    }
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) line[c] = m[r * size + c];
    runs(); windows();
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) line[r] = m[r * size + c];
    runs(); windows();
  }
  for (let r = 0; r + 1 < size; r++) {
    for (let c = 0; c + 1 < size; c++) {
      const v = m[r * size + c];
      if (v === m[r * size + c + 1] && v === m[(r + 1) * size + c] && v === m[(r + 1) * size + c + 1]) sum += 3;
    }
  }
  let dark = 0;
  for (let i = 0; i < m.length; i++) dark += m[i];
  const total = size * size;
  sum += 10 * Math.floor(Math.abs(dark * 20 - total * 10) / total);
  return sum;
}

/**
 * @param {string} text  ASCII 或 UTF-8 字符串
 * @param {object} [opt] { level: 'L'|'M'|'Q'|'H' }，默认 'M'
 * @returns {{ size:number, modules:number[], version:number, level:string, mask:number }}
 */
export function qrMatrix(text, opt) {
  const level = (opt && opt.level) || 'M';
  if (!(level in LEVEL_BITS)) throw new Error('qr: bad level ' + level);
  const payload = utf8Bytes(String(text));

  let version = 0;
  for (let v = 1; v <= 40; v++) {
    if (4 + ccBits(v) + payload.length * 8 <= versionInfo(v, level).data * 8) { version = v; break; }
  }
  if (!version) throw new Error('qr: payload too long for version 40');

  // 位流：模式 0100 + 长度 + 数据，终止符最多 4 个 0，补到整字节，再用 EC/11 交替填充
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(4, 4); push(payload.length, ccBits(version));
  for (const b of payload) push(b, 8);
  const dataCw = versionInfo(version, level).data;
  for (let i = 0; i < 4 && bits.length < dataCw * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let x = 0;
    for (let j = 0; j < 8; j++) x = (x << 1) | bits[i + j];
    cw.push(x);
  }
  for (let p = 0; cw.length < dataCw; p++) cw.push(p % 2 === 0 ? 0xec : 0x11);

  // 分块、RS、交织（先数据后 EC，各自按块轮转）
  const info = versionInfo(version, level);
  const lens = [];
  for (const [n, dlen] of info.groups) for (let i = 0; i < n; i++) lens.push(dlen);
  let off = 0;
  const dataParts = lens.map(n => cw.slice(off, (off += n)));
  const ecParts = dataParts.map(d => rsEncodeBlock(d, info.ecPerBlock));
  const all = [];
  const maxD = lens.reduce((a, b) => Math.max(a, b), 0);
  for (let i = 0; i < maxD; i++) for (const d of dataParts) if (i < d.length) all.push(d[i]);
  for (let i = 0; i < info.ecPerBlock; i++) for (const e of ecParts) all.push(e[i]);

  const size = info.size;
  const mods = new Uint8Array(size * size);
  const func = new Uint8Array(size * size); // 功能/保留位：不放数据、不参与掩码
  const put = (r, c, v) => { mods[r * size + c] = v; func[r * size + c] = 1; };

  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const in7 = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const ring = in7 && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        put(r, c, ring || core ? 1 : 0);
      }
    }
  }
  for (let i = 8; i <= size - 9; i++) { put(6, i, i % 2 === 0 ? 1 : 0); put(i, 6, i % 2 === 0 ? 1 : 0); }
  if (version >= 2) {
    const last = size - 7;
    for (const r of ALIGN_CENTERS[version]) {
      for (const c of ALIGN_CENTERS[version]) {
        if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) put(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) === 1 ? 0 : 1);
        }
      }
    }
  }

  // 格式信息两份拷贝的 bit i 落点（i=0 为最低位），与生成多项式写法配套
  const FMT = [];
  for (let i = 0; i < 15; i++) {
    const a = i < 6 ? [i, 8] : (i === 6 ? [7, 8] : (i === 7 ? [8, 8] : (i === 8 ? [8, 7] : [8, 14 - i])));
    const b = i < 8 ? [8, size - 1 - i] : [size - 15 + i, 8];
    FMT.push([a, b]);
  }
  for (const [a, b] of FMT) { func[a[0] * size + a[1]] = 1; func[b[0] * size + b[1]] = 1; }
  put(size - 8, 8, 1); // 固定的暗模块

  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        const bit = (vb >> (i * 3 + j)) & 1;
        put(i, size - 11 + j, bit);
        put(size - 11 + j, i, bit);
      }
    }
  }

  // 数据摆放：右下角起，两列一组上下交替；遇到第 6 列（timing）整组左移一列跳过
  const stream = [];
  for (const b of all) for (let i = 7; i >= 0; i--) stream.push((b >> i) & 1);
  let bi = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (func[r * size + c]) continue;
        mods[r * size + c] = bi < stream.length ? stream[bi] : 0;
        bi++;
      }
    }
  }

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m2 = new Uint8Array(mods);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) if (!func[r * size + c] && MASKS[mask](r, c)) m2[r * size + c] ^= 1;
    }
    const fb = formatBits(level, mask);
    for (let i = 0; i < 15; i++) {
      const v = (fb >> i) & 1;
      m2[FMT[i][0][0] * size + FMT[i][0][1]] = v;
      m2[FMT[i][1][0] * size + FMT[i][1][1]] = v;
    }
    const p = penalty(m2, size);
    if (!best || p < best.p) best = { mask, p, m2 };
  }

  return { size, modules: Array.from(best.m2), version, level, mask: best.mask };
}
