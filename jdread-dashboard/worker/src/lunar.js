// 农历（中国时区）天文实算，不依赖外部接口、不依赖年代表。
// 规则：两次朔日之间为一个朔望月；含冬至的月定名为 11 月；从 11 月起第一个没有中气的月是闰月，
//       闰月沿用上一个月的名号。
// 和 solar.js 一样是纯函数：同一个公历日永远得到同一个农历日 —— 这是脏区 hash 成立的前提。
// 精度：Meeus 第 49 章的朔时刻对 1900-2100 在分钟级；ΔT 只用低精度拟合，
//       误差几十秒，只有朔恰好落在北京时间午夜前后一分钟内才可能差一天，可以忽略。

import { sunApparentLongitude } from './solar.js';

const DAY = 86400000;
const CN_TZ_MS = 8 * 3600 * 1000;
const D2R = Math.PI / 180;
const NEW_MOON_EPOCH_JDE = 2451550.09766; // k=0：2000-01-06 18:14（TT）
const SYNODIC = 29.530588861;

function jdToMs(jd) { return (jd - 2440587.5) * DAY; }
function msToJd(ms) { return ms / DAY + 2440587.5; }

// ΔT = TT - UT（秒）。屏显用途只要分钟级，取一条覆盖 1900-2150 的平滑拟合即可。
function deltaT(year) {
  if (year >= 2005) { const t = year - 2000; return 62.92 + 0.32218 * t + 0.005589 * t * t; }
  if (year >= 1986) { const t = Math.min(5, Math.max(-15, year - 2000)); return 63.86 + 0.3345 * t - 0.060374 * t * t; }
  const u = (year - 1850) / 100;
  return -20 + 32 * u * u;
}

// Meeus 第 49 章：第 k 次朔的 JDE，保留全部周期项。
function newMoonJde(k) {
  const T = k / 1236.85;
  const jde = NEW_MOON_EPOCH_JDE + SYNODIC * k + 0.00015437 * T * T
    - 0.000000150 * T * T * T + 0.00000000073 * T * T * T * T;
  const M = (2.5534 + 29.10535670 * k - 0.00000149 * T * T - 0.000000089 * T * T * T) * D2R;
  const Mp = (201.5643 + 385.81691829 * k + 0.0107582 * T * T + 0.00001238 * T * T * T
    - 0.0000000586 * T * T * T * T) * D2R;
  const F = (160.7108 + 390.67050646 * k - 0.0016118 * T * T - 0.00000227 * T * T * T
    + 0.000000011 * T * T * T * T) * D2R;
  const E = 1 - 0.002516 * T - 0.0000074 * T * T;
  const corr = -0.40720 * Math.sin(Mp) + 0.17241 * E * Math.sin(M) + 0.01608 * Math.sin(2 * Mp)
    + 0.01039 * Math.sin(2 * F) + 0.00739 * E * Math.sin(Mp - M) - 0.00514 * E * Math.sin(Mp + M)
    + 0.00208 * E * E * Math.sin(2 * M) - 0.00111 * Math.sin(Mp - 2 * F) - 0.00057 * Math.sin(Mp + 2 * F)
    + 0.00056 * E * Math.sin(2 * Mp - M) - 0.00042 * Math.sin(3 * Mp) + 0.00042 * E * Math.sin(M + 2 * F)
    + 0.00038 * E * Math.sin(M - 2 * F) - 0.00024 * E * Math.sin(2 * Mp - M) - 0.00017 * Math.sin(F)
    - 0.00007 * Math.sin(Mp - 2 * M) - 0.00004 * Math.sin(3 * M) + 0.00004 * Math.sin(Mp + M)
    + 0.00003 * Math.sin(Mp + M - 2 * F) + 0.00003 * Math.sin(2 * Mp + 2 * F)
    - 0.00003 * Math.sin(Mp + 2 * F) + 0.00003 * Math.sin(Mp - 2 * F);
  return jde + corr;
}

// 朔的 UTC 毫秒。ΔT 用这一次朔自己所在年份的拟合值，跨年也不用换调用方给年份。
function newMoonMs(k) {
  const jde = newMoonJde(k);
  const year = new Date(jdToMs(jde)).getUTCFullYear();
  return jdToMs(jde - deltaT(year) / 86400);
}

// 距 ms 最近且不晚于它的那次朔
function newMoonAtOrBefore(ms) {
  let k = Math.round((msToJd(ms) - NEW_MOON_EPOCH_JDE) / SYNODIC);
  while (newMoonMs(k) > ms) k--;
  while (newMoonMs(k + 1) <= ms) k++;
  return { k: k, ms: newMoonMs(k) };
}

// 解绕黄经：保证 t 附近的连续值落在 ref 的 ±180° 内
function lonAt(ms, ref) {
  let l = sunApparentLongitude(ms);
  while (l < ref - 180) l += 360;
  while (l >= ref + 180) l -= 360;
  return l;
}

// 冬至时刻（黄经 270°）：12/15~12/28 之间单调，二分收敛
export function winterSolstice(year) {
  let lo = Date.UTC(year, 11, 15), hi = Date.UTC(year, 11, 28);
  const ref = sunApparentLongitude(lo);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (lonAt(mid, ref) < 270) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// 该朔望月是否含中气（黄经 30° 的整数倍）。朔望月约 29.5 天，太阳走约 29°，最多跨一个。
// 必须按"北京日历日"划区间，不能按朔的瞬间：朔若落在当天中午，这一天仍然是上个月的尾巴；
// 而中气只要和朔同一日，就归新一个月。2020 夏至、2025 处暑、2023 谷雨都正好撞上朔日，
// 按瞬间算会把闰月判晚一个月 —— 这是紫金山天文台的历表与"纯瞬间算法"唯一的分歧点。
function hasMidTerm(fromMs, toMs) {
  const lo = cnDay(fromMs) * DAY - CN_TZ_MS; // 本月初一 00:00（北京）
  const hi = cnDay(toMs) * DAY - CN_TZ_MS;   // 下月初一 00:00（北京，不含）
  const ref = sunApparentLongitude(lo);
  return Math.floor(lonAt(hi, ref) / 30) > Math.floor(lonAt(lo, ref) / 30);
}

const MONTH_CN = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
const DAY_CN = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];

function cnDay(ms) { return Math.floor((ms + CN_TZ_MS) / DAY); }

/**
 * 公历（北京时间）-> 农历。ym/d 是北京时间看到的年月日。
 * 返回 { month:1..12, day:1..30, leap:bool, monthCn:'九', dayCn:'初六', text:'九月初六' }
 */
export function lunarFor(y, m, d) {
  const target = Date.UTC(y, m - 1, d, 12, 0) - CN_TZ_MS; // 当天北京正午对应的 UTC

  // 锚点：把 target 往前最近的那个冬至所在的月定为 11 月。
  // 1~2 月的 target 会锚到上一年的冬至（12 月），此时"下一个冬至"就是本年的。
  let wsYear = y;
  if (winterSolstice(wsYear) > target) wsYear--;
  const ws = winterSolstice(wsYear);
  const nextWs = winterSolstice(wsYear + 1);

  const start = newMoonAtOrBefore(ws);
  const months = [];
  // 必须一路排到下一个冬至之后：闰月要靠"两个冬至之间排满 13 个月"来判定，
  // 只排到 target 会在上半年就断，闰月永远看不见。
  for (let i = 0; i < 15; i++) {
    const cur = i === 0 ? start.ms : newMoonMs(start.k + i);
    const nxt = newMoonMs(start.k + i + 1);
    months.push({ start: cur, end: nxt, mid: hasMidTerm(cur, nxt) });
    if (nxt > nextWs) break;
  }

  // 两个冬至之间若排满 13 个朔望月，第一个无中气的月就是闰月。
  // 11 月本身必含冬至，所以从第二个月往后找；跨到下一个冬至之后多算一个月无害（它必含中气）。
  const span = months.filter(mm => mm.start < nextWs);
  const leapIdx = span.length >= 13 ? span.findIndex((mm, i) => i > 0 && !mm.mid) : -1;

  // 月份归属看北京日历日，不看朔的瞬间：朔落在当天中午之前，这天就是初一。
  const td = cnDay(target);
  let num = 11, leap = false, idx = -1;
  for (let i = 0; i < months.length; i++) {
    const isLeap = i === leapIdx;
    if (i > 0 && !isLeap) num = num % 12 + 1;
    if (td >= cnDay(months[i].start) && td < cnDay(months[i].end)) { leap = isLeap; idx = i; break; }
  }
  if (idx < 0) return null; // 极端边界（排不满 15 个月）时宁可留空也不给错日期
  const day = td - cnDay(months[idx].start) + 1;
  const dayCn = DAY_CN[Math.max(0, Math.min(29, day - 1))];
  const monthCn = (leap ? '闰' : '') + MONTH_CN[(num - 1) % 12];
  return { month: num, day: day, leap: leap, monthCn: monthCn, dayCn: dayCn, text: monthCn + '月' + dayCn };
}

export function lunarText(y, m, d) {
  const l = lunarFor(y, m, d);
  return l ? l.text : '';
}
