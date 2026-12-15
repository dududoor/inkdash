// 和风天气凭证解析：重点是控制台粘贴用的紧凑私钥写法（QWEATHER_KEY_DER）。
// 跑法：node test/qweather.test.mjs
import { qweatherConfig, fetchWeatherQWeather } from '../src/collect.js';

let fail = 0;
const ok = (cond, msg) => {
  if (!cond) fail++;
  console.log((cond ? 'OK  ' : 'FAIL') + ' ' + msg);
};

// 现生成一对 Ed25519 密钥，私钥导成 PKCS#8：模拟真实环境里那两个 base64url 值
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
const derB64u = Buffer.from(der).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const seedB64u = Buffer.from(der.slice(der.length - 32)).toString('base64url');

const ENV = { QWEATHER_HOST: 'unit.test.re.qweatherapi.com', QWEATHER_KID: 'KID', QWEATHER_UID: 'UID', QWEATHER_SUB: 'SUB' };

ok(qweatherConfig(ENV) === null, '四样齐全但没私钥 → null（走免费源）');
ok(qweatherConfig({ QWEATHER_KEY_DER: derB64u }) === null, '只有私钥没 host → null');

const cfgDer = qweatherConfig(Object.assign({}, ENV, { QWEATHER_KEY_DER: derB64u }));
ok(cfgDer && cfgDer.der && cfgDer.der.length === 48, 'PKCS#8 DER（64 字符）解析成 48 字节');
ok(cfgDer.der.length === der.length && cfgDer.der.every((b, i) => b === der[i]), 'DER 字节与导出结果一致');

const cfgSeed = qweatherConfig(Object.assign({}, ENV, { QWEATHER_KEY_DER: seedB64u }));
ok(cfgSeed && cfgSeed.der && cfgSeed.der.length === 48, '裸种子（43 字符）补成 PKCS#8');
ok(cfgSeed.der && cfgSeed.der.slice(-32).every((b, i) => b === der[der.length - 32 + i]), '补齐后种子字节没变');

ok(qweatherConfig(Object.assign({}, ENV, { QWEATHER_KEY_DER: 'not base64 !!' })) === null, '坏值 → null，不抛');

// 假 fetch：验证派生出的 JWT 能真正签名（三段），并把 v7 字段解析对
const seen = {};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt) => {
  const u = String(url);
  const p = new URL(u).pathname + new URL(u).search;
  seen[p.split('?')[0]] = opt && opt.headers && opt.headers.Authorization;
  if (u.includes('/v7/weather/now')) {
    return { ok: true, json: async () => ({ code: '200', now: { temp: '9', feelsLike: '7', humidity: '55', windSpeed: '12', text: '多云' } }) };
  }
  if (u.includes('/v7/weather/3d')) {
    return { ok: true, json: async () => ({ code: '200', daily: [{ tempMax: '15', tempMin: '4', sunrise: '06:20', sunset: '17:30' }] }) };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};
try {
  const w = await fetchWeatherQWeather(39.9, 116.4, cfgDer);
  ok(w.provider === 'qweather', 'provider=qweather');
  ok(w.temp === 9 && w.hi === 15 && w.lo === 4 && w.text === '多云', 'v7 字段解析正确');
  ok(seen['/v7/weather/now'] === seen['/v7/weather/3d'], '两个请求复用同一个 token');
  ok(/^Bearer [^.]+(\.[^.]+){2}$/.test(seen['/v7/weather/now'] || ''), 'Authorization 是 Bearer + 三段 JWT');
} finally {
  globalThis.fetch = realFetch;
}

// 实况质量护栏：报"雾"却给 8km 能见度是自相矛盾（2026-11-04 苏州网格实测），
// 必须抛错让 fetchWeatherAny 换免费源；真雾和霾都不能被误伤
async function wxWith(now) {
  const real = globalThis.fetch;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes('/v7/weather/now')) return { ok: true, json: async () => ({ code: '200', now }) };
    if (u.includes('/v7/weather/3d')) return { ok: true, json: async () => ({ code: '200', daily: [{ tempMax: '19', tempMin: '15' }] }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    return await fetchWeatherQWeather(39.90, 116.40, cfgDer);
  } finally {
    globalThis.fetch = real;
  }
}

let threw = '';
try { await wxWith({ text: '雾', vis: '8', temp: '17', precip: '2.1' }); } catch (e) { threw = String(e.message || e); }
ok(/不可信/.test(threw), '雾 + vis 8km → 判伪并抛错（换免费源）');
const fogOk = await wxWith({ text: '大雾', vis: '0.5', temp: '6' });
ok(fogOk.text === '大雾', '真雾（vis 0.5km）照常采用');
const hazeOk = await wxWith({ text: '霾', vis: '8', temp: '17' });
ok(hazeOk.text === '霾', '霾不受雾的能见度规则误伤');

console.log('\nfail=' + fail);
process.exitCode = fail ? 1 : 0;
