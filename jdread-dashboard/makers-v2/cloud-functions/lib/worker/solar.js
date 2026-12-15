// 节气用太阳黄经实算（Meeus 低精度视日黄经，误差 <0.3 天，够显示用），
// 不依赖外部 API、不依赖年代表，2000-2200 直接可用。

const D2R = Math.PI / 180;
const CN_TZ = 8 * 60; // Asia/Shanghai 固定 UTC+8，无夏令时
const DAY = 86400000;

function julianDay(msUtc) {
  return msUtc / DAY + 2440587.5;
}

// 视日黄经（度，0..360）
export function sunApparentLongitude(msUtc) {
  const T = (julianDay(msUtc) - 2451545.0) / 36525.0;
  const L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
  const M = 357.52911 + 35999.05029 * T - 0.0001537 * T * T;
  const C =
    (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M * D2R) +
    (0.019993 - 0.000101 * T) * Math.sin(2 * M * D2R) +
    0.000289 * Math.sin(3 * M * D2R);
  const omega = 125.04 - 1934.136 * T;
  const lon = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * D2R);
  return ((lon % 360) + 360) % 360;
}

// 黄经 0°=春分，每 15° 一个节气，从春分起排
const TERMS = [
  '春分', '清明', '谷雨', '立夏', '小满', '芒种',
  '夏至', '小暑', '大暑', '立秋', '处暑', '白露',
  '秋分', '寒露', '霜降', '立冬', '小雪', '大雪',
  '冬至', '小寒', '大寒', '立春', '雨水', '惊蛰'
];

// 在 ref 附近取连续（解绕）黄经，避免 359->0 跳变
function unwrap(tMs, ref) {
  let l = sunApparentLongitude(tMs);
  while (l < ref - 180) l += 360;
  while (l >= ref + 180) l -= 360;
  return l;
}

// 该公历年内的 24 个节气时刻（UTC ms）。逐日扫 + 二分收敛。
export function termMoments(year) {
  const t0 = Date.UTC(year - 1, 10, 1); // 11 月起，覆盖跨年的一月节气
  const t1 = Date.UTC(year, 11, 31);
  const found = [];
  let prevT = t0;
  let prevL = sunApparentLongitude(t0);
  for (let t = t0 + DAY; t <= t1; t += DAY) {
    const l = unwrap(t, prevL);
    const kFrom = Math.floor(prevL / 15), kTo = Math.floor(l / 15);
    for (let k = kFrom + 1; k <= kTo; k++) {
      const target = k * 15;
      let lo = prevT, hi = t;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (unwrap(mid, prevL) < target) lo = mid; else hi = mid;
      }
      found.push({ lon: target, ms: (lo + hi) / 2 });
    }
    prevT = t; prevL = l;
  }
  return found;
}

function cnDayKey(msUtc) {
  const d = new Date(msUtc + CN_TZ * 60000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// { '20261008': '寒露', ... } —— 只保留落在该公历年的日期
export function solarTermsForYear(year) {
  const map = {};
  termMoments(year).forEach(function (e) {
    const key = cnDayKey(e.ms);
    if (String(key).slice(0, 4) !== String(year)) return;
    const idx = ((Math.round(e.lon / 15) % 24) + 24) % 24;
    map[key] = TERMS[idx];
  });
  return map;
}

const FIXED_HOLIDAYS = {
  '0101': '元旦', '0214': '情人节', '0308': '妇女节', '0312': '植树节',
  '0401': '愚人节', '0501': '劳动节', '0504': '青年节', '0601': '儿童节',
  '0701': '建党节', '0801': '建军节', '0910': '教师节', '1001': '国庆节',
  '1024': '程序员节', '1111': '双十一', '1213': '国家公祭日', '1225': '圣诞节'
};

export function fixedHoliday(mmdd) {
  return FIXED_HOLIDAYS[mmdd] || null;
}

export function cnDateParts(nowMs) {
  const d = new Date(nowMs + CN_TZ * 60000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    wk: d.getUTCDay(),
    key: d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate(),
    md: String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0'),
    hh: d.getUTCHours(),
    mi: d.getUTCMinutes()
  };
}
