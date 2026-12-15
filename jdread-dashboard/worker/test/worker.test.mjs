// Worker 路由集成测试：内存 KV + 假 Assets + 假 fetch，把 index.js 整条链路跑一遍。
// 跑法：node test/worker.test.mjs

let fail = 0;
function ok(cond, msg) {
  if (!cond) { fail++; console.log('  FAIL ' + msg); } else console.log('  ok   ' + msg);
}

const WORKER = (await import('../src/index.js')).default;

// —— 假网络
const WX = {
  current: { temperature_2m: 21, relative_humidity_2m: 60, apparent_temperature: 20, weather_code: 1, wind_speed_10m: 8 },
  daily: { temperature_2m_max: [24], temperature_2m_min: [17], precipitation_probability_max: [30], sunrise: ['2026-10-16T06:12'], sunset: ['2026-10-16T17:38'] }
};
let calHits = 0;
let cloudBody = '';
globalThis.fetch = async function (url) {
  const u = String(url);
  const res = (body, status, type) => ({
    ok: status < 400, status,
    headers: { get: k => (String(k).toLowerCase() === 'content-type' ? type : null) },
    text: async () => body, json: async () => JSON.parse(body),
    arrayBuffer: async () => { const a = new Uint8Array(20000); a[0] = 0xff; a[1] = 0xd8; return a.buffer; }
  });
  if (u.includes('open-meteo')) return res(JSON.stringify(WX), 200, 'application/json');
  if (u.includes('cloud.test/screen.json')) return res(cloudBody, 200, 'application/json');
  if (u.includes('cloud.test/html')) return res('<html>维护中</html>', 200, 'text/html');
  if (u.includes('owspace')) { calHits++; return res('x', 200, 'image/jpeg'); }
  if (u.includes('sspai.com/feed') || u.includes('ifanr.com/feed')) {
    let items = '';
    for (let i = 0; i < 5; i++) {
      items += '<item><title>集成测试' + (u.includes('sspai') ? '少数派' : '爱范儿') + '第' + i + '条标题内容要足够长一点点</title>' +
        '<link>https://x/' + i + '</link><pubDate>' + new Date(Date.UTC(2026, 9, 16, 2, i)).toUTCString() + '</pubDate></item>';
    }
    return res('<rss version="2.0"><channel>' + items + '</channel></rss>', 200, 'application/rss+xml');
  }
  throw new Error('mock 不认识 ' + u);
};

// —— 假 KV
function memKV() {
  const m = new Map();
  return {
    get: async k => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async k => { m.delete(k); },
    list: async (opts) => {
      const prefix = (opts && opts.prefix) || '';
      return { keys: Array.from(m.keys()).filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    },
    _m: m
  };
}
const ASSETS = { fetch: async () => new Response('<html>stub</html>', { headers: { 'content-type': 'text/html' } }) };
const env = { DB: memKV(), ADMIN_TOKEN: 'test-token', ASSETS };
const waits = [];
const ctx = { waitUntil: p => { waits.push(p); p.catch(() => {}); } };

async function req(path, init) {
  const r = new Request('https://w.dev' + path, init);
  const resp = await WORKER.fetch(r, env, ctx);
  const body = await resp.text();
  let json = null;
  try { json = JSON.parse(body); } catch (e) { /* html/text */ }
  return { status: resp.status, headers: resp.headers, body, json };
}
const auth = { authorization: 'Bearer super-secret-1' };
const post = (path, obj) => ({ method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': 'test-token' }, body: JSON.stringify(obj) });

console.log('\n== 鉴权');
ok((await req('/api/config')).status === 401, '无 token 读配置应 401');
ok((await req('/api/config', { headers: { 'x-admin-token': 'wrong' } })).status === 401, '错 token 应 401');
ok((await req('/api/screen')).status === 200, '/screen.json 设备端不需要 token');

console.log('\n== 冷启动');
const first = await req('/screen.json');
ok(first.status === 200 && first.json && first.json.bands && first.json.bands.length >= 6,
  '冷启动直接产出 screen.json（' + first.status + ' ' + first.body.slice(0, 220) + '）');
ok(first.json && first.json.contentHash && first.json.contentHash.length >= 6, 'contentHash 有值');
ok(await env.DB.get('snapshot') !== null, '快照已写进 KV');
ok(!!first.headers.get('cache-control'), '带 Cache-Control：' + first.headers.get('cache-control'));

console.log('\n== 配置读写 + 打码');
const cfg = (await req('/api/config', { headers: { 'x-admin-token': 'test-token' } })).json;
cfg.quota.push({ id: 'mine', name: '我的接口', type: 'demo', on: true, unit: 'Cr', total: 100 });
cfg.quota.push({
  id: 'real', name: '真实用量', type: 'json', on: false,
  url: 'https://api.example.com/usage?d={{date}}', usedPath: 'data.used', totalPath: 'data.total',
  headers: auth
});
const saved = await req('/api/config', post('/api/config', cfg));
ok(saved.status === 200 && saved.json.ok, '保存成功，hash ' + String(saved.json.hash).slice(0, 8));
const back = (await req('/api/config', { headers: { 'x-admin-token': 'test-token' } })).json;
ok(back.quota.find(q => q.id === 'real').headers.authorization === '••••••', '回显时 authorization 被打码');
ok(JSON.parse(await env.DB.get('config')).quota.find(q => q.id === 'real').headers.authorization === 'Bearer super-secret-1', 'KV 里存的仍是原值');

// 打码值原样提交回去，不能被 •••••• 覆盖
const echo = back;
echo.quota.find(q => q.id === 'mine').on = true;
await req('/api/config', post('/api/config', echo));
ok(JSON.parse(await env.DB.get('config')).quota.find(q => q.id === 'real').headers.authorization === 'Bearer super-secret-1',
  '提交打码占位符时保留旧 token');

console.log('\n== 预览不落库、Provider 试取');
const snapBefore = await env.DB.get('snapshot');
const pv = await req('/api/preview', post('/api/preview', back));
ok(pv.status === 200 && pv.json.bands.length === back.bands.length + 1, '预览 band 数 = 配置带数 + status');
ok(pv.json.lock.skipped === true && pv.json.lock.ok === false, '预览不去打单向历，标 skipped 让设备自己试');
ok(await env.DB.get('snapshot') === snapBefore, '预览不写 KV');
const pt = await req('/api/providers/test', post('/api/providers/test', { id: 'probe1', name: '探针', type: 'demo', on: true, unit: 'Cr', total: 500 }));
ok(pt.json.ok === true && pt.json.row.total === 500, '未保存的 demo provider 能单独试取：' + pt.json.row.used + '/' + pt.json.row.total);
const ptf = await req('/api/providers/test', post('/api/providers/test', { id: 'probe2', name: '坏接口', type: 'json', on: true, url: 'https://api.example.com/nope', usedPath: 'a', totalPath: 'b' }));
ok(ptf.json.ok === false && /不认识|HTTP|mock/.test(ptf.json.row.err), '坏接口返回错误而不是 500：' + ptf.json.row.err);

console.log('\n== 手动刷新 + 定时任务');
const r1 = await req('/api/refresh', post('/api/refresh', {}));
ok(r1.json.ok && r1.json.generatedAt > 0, '手动刷新写回 generatedAt');
await WORKER.scheduled({ cron: '*/10 * * * *' }, env, ctx);
await Promise.all(waits);
const logs = (await req('/api/log', { headers: { 'x-admin-token': 'test-token' } })).json;
ok(logs.length >= 3, '同步日志有累积（' + logs.length + ' 条）');
ok(logs[0].reason.indexOf('cron') === 0, '最新一条来自 cron：' + logs[0].reason);
ok(logs.every(l => l.ts), '日志条目都带时间');

console.log('\n== 数据源复验');
const pr = await req('/api/probe', { headers: { 'x-admin-token': 'test-token' } });
ok(pr.json.sources.length === back.sources.length, 'probe 覆盖全部 ' + pr.json.sources.length + ' 个源');
ok(pr.json.sources.filter(s => s.ok).length === 2, 'mock 里只有 2 个源应判 OK，实得 ' + pr.json.sources.filter(s => s.ok).length);
ok(pr.json.weather && pr.json.weather.temp === 21, 'probe 天气通：' + pr.json.weather.text + ' ' + pr.json.weather.temp + '℃');
ok(pr.json.calendar && pr.json.calendar.ok === true, 'probe 单向历通');

console.log('\n== 单向历代理 /card.jpg');
const card = await WORKER.fetch(new Request('https://w.dev/card.jpg'), env, ctx);
ok(card.status === 200, '设备端够得着 worker 就能拿到当天的单向历：' + card.status);
ok(/^image\/jpeg/.test(card.headers.get('content-type') || ''), 'Content-Type 是 image/jpeg：' + card.headers.get('content-type'));
const hitsAfterFirst = calHits;
const card2 = await WORKER.fetch(new Request('https://w.dev/card.jpg'), env, ctx);
ok(card2.status === 200 && calHits === hitsAfterFirst, '同一天第二次走进程内缓存，不再打上游（累计 ' + calHits + ' 次）');
const fresh = await WORKER.fetch(new Request('https://w.dev/card.jpg'), { DB: memKV(), ADMIN_TOKEN: 't' }, ctx);
ok(fresh.status === 503, 'KV 里还没有快照时明确 503，不返回半张图：' + fresh.status);

console.log('\n== 脏区：内容没变时 hash 不动');
const a = (await req('/screen.json')).json;
const b = (await req('/screen.json')).json;
ok(a.contentHash === b.contentHash, '两次读取 hash 相同（KV 快照未重建）');
ok(a.generatedAt === b.generatedAt, '读快照不会改 generatedAt');
const rc = await req('/api/refresh', post('/api/refresh', {}));
const c = (await req('/screen.json')).json;
const changed = c.bands.filter(bb => bb.hash !== a.bands.find(x => x.id === bb.id).hash).map(bb => bb.id);
ok(rc.json.hash !== undefined, '刷新后 hash：' + String(rc.json.hash).slice(0, 8) + ' vs ' + String(a.contentHash).slice(0, 8));
ok(changed.length === 0 || changed.join() === 'foot', '重建后脏区最多只有 foot，实得 [' + changed.join(',') + ']');

console.log('\n== 熄屏图只在设备本地：推图通路已删除，只剩上报');
ok((await WORKER.fetch(new Request('https://w.dev/standby.jpg?id=1'), env, ctx)).status === 404, '云端取推送图的路由已删除');
ok((await WORKER.fetch(new Request('https://w.dev/shutdown.png'), env, ctx)).status === 404, '关机图取图路由已删除');
ok((await WORKER.fetch(new Request('https://w.dev/bootimg'), env, ctx)).status === 404, '开机图取图路由已删除');
const T = { headers: { 'x-admin-token': 'test-token' } };
ok((await req('/api/standby', T)).status === 404, '推图清单接口已删除');
ok((await req('/api/shutdownimg', T)).status === 404, '关机图接口已删除');
ok((await req('/api/bootimg', T)).status === 404, '开机图接口已删除');
ok((await req('/api/standby/local', T)).status === 404, '原图槽扫描接口已删除');
const pre = (await req('/screen.json')).json;
const footLine = s => {
  const g = s.bands.find(b => b.type === 'lights').groups.find(x => x.title === '熄屏');
  return g.lines[g.lines.length - 1];
};
ok(footLine(pre) === '灭屏图在设备页管理', '设备还没报过张数时不凭空写 0，实得 ' + footLine(pre));
// 设备每轮把 Wi-Fi 地址和本机张数拼在 poll 串上；公网地址不当入口
await req('/screen.json?d=8.8.8.8&dp=8787&ln=7');
await Promise.all(waits.splice(0));
const pub = JSON.parse(await env.DB.get('device'));
ok(pub && pub.ip === '' && pub.n === 7, '公网地址不记入口，但张数照记：' + JSON.stringify(pub));
const withDev = (await req('/screen.json?d=192.0.2.20&dp=8787&ln=7')).json;
const dev = JSON.parse(await env.DB.get('device'));
ok(dev.ip === '192.0.2.20' && dev.port === 8787, '私网地址记下来给配置页拼链接');
ok(footLine(withDev) === '本机管理 7 张 · 灭屏轮播', '张数变了当场补进屏脚，实得 ' + footLine(withDev));
const beforeNoChange = JSON.parse(await env.DB.get('device')).at;
await req('/screen.json?d=192.0.2.20&dp=8787&ln=7');
await Promise.all(waits.splice(0));
ok(JSON.parse(await env.DB.get('device')).at === beforeNoChange, '内容没变不重复写 KV（省配额）');
// 下一轮 poll 才带得出设备地址（上报挂在 waitUntil 里，本轮响应早于它落地）
const devJson = (await req('/screen.json')).json;
ok(devJson.device && devJson.device.ip === '192.0.2.20' && devJson.device.n === 7,
  '/screen.json.device 带给配置页的就是入口 + 本机张数');
ok(!devJson.lock.standby && !devJson.lock.shutdown && !devJson.lock.boot && !devJson.lock.local,
  '协议里已经没有云端图片指令块');
await req('/screen.json?d=192.0.2.20&dp=8787&ln=abc');
await Promise.all(waits.splice(0));
ok(JSON.parse(await env.DB.get('device')).n === 0, '脏 ln 落回 0，不会把屏脚弄成 NaN');
await req('/screen.json?d=192.0.2.20&dp=8787&ln=9');
await Promise.all(waits.splice(0));
await req('/screen.json');
await Promise.all(waits.splice(0));
ok(JSON.parse(await env.DB.get('device')).n === 9, '不带 ln 的那一轮不会把已记的张数清掉');

console.log('\n== 云端接入');
cloudBody = await env.DB.get('snapshot');
const ct = await req('/api/cloud/test', post('/api/cloud/test', { url: 'https://cloud.test/screen.json' }));
ok(ct.status === 200 && ct.json.ok === true, '云端探针连通并识别 screen.json');
ok(ct.json.sameAsLocal === true && ct.json.bands > 0, '云端 hash 与本机一致：' + ct.json.hash);
ok(ct.json.readonly === false, '本地快照没有被误标只读');
const cbad = await req('/api/cloud/test', post('/api/cloud/test', { url: 'https://cloud.test/html' }));
ok(cbad.json.ok === false && /不是 JSON/.test(cbad.json.error), '200 HTML 判失败：' + cbad.json.error);
const cempty = await req('/api/cloud/test', post('/api/cloud/test', { url: 'ftp://x' }));
ok(cempty.json.ok === false && /http/.test(cempty.json.error), '非 http(s) 地址直接拒绝');
const cfgNow = (await req('/api/config', { headers: { 'x-admin-token': 'test-token' } })).json;
cfgNow.cloud = { on: true, url: 'https://cloud.test/screen.json' };
await req('/api/config', post('/api/config', cfgNow));
const sc = (await req('/screen.json')).json;
ok(sc.cloud && sc.cloud.on === true && sc.cloud.url === 'https://cloud.test/screen.json', '云端开关随本机快照下发');
ok(sc.contentHash === ct.json.hash, '开关云端不改变 contentHash');
cfgNow.cloud = { on: true, url: '' };
await req('/api/config', post('/api/config', cfgNow));
const sc2 = (await req('/screen.json')).json;
ok(sc2.cloud.on === false, '没填地址时 on 自动落回 false');

console.log('\n== 导出 / 每日备份');
const ex = await req('/api/export', { headers: { 'x-admin-token': 'test-token' } });
ok(ex.status === 200 && ex.json.format === 'jdread-kv-backup', '完整备份格式正确');
ok(ex.json.keys.config && ex.json.keys.snapshot && ex.json.keys.device, '备份含配置/快照/设备上报');
ok(!ex.json.keys.standby && !ex.json.keys.shutdownimg && !ex.json.keys.bootimg, '后端已经没有图片本体');
ok(!Object.keys(ex.json.keys).some(k => k === 'log' || k.startsWith('calcache:')), '备份排除日志与日历缓存');
ok(/attachment; filename="jdread-backup-\d{8}-\d{4}\.json"/.test(ex.headers.get('content-disposition') || ''),
  '下载文件名带时间戳：' + ex.headers.get('content-disposition'));
const eo = await req('/api/export/edgeone.json', { headers: { 'x-admin-token': 'test-token' } });
ok(eo.status === 200 && eo.json.readonly === true, 'EdgeOne 包标记只读');
ok(eo.json.lock.cal.days.length === 0 && eo.json.lock.cal.url === '/card.jpg?d=', '静态包清空日历离线清单');
ok(eo.json.device === undefined, '静态包不携带设备局域网地址');
ok(eo.json.bands.length > 0 && eo.json.contentHash, '静态包保留正文与 hash');
const noBackup = await req('/api/backup/status', { headers: { 'x-admin-token': 'test-token' } });
ok(noBackup.json.available === false, '未绑定 BACKUP 时明确返回不可用');
const backupEnv = Object.assign({}, env, {
  BACKUP: {
    status: async () => ({ count: 2, todayDone: true, latest: { name: 'jdread-20261020.json', bytes: 1234, at: '2026-10-20T04:00:00.000Z' } }),
    run: async () => ({ count: 3, todayDone: true, latest: { name: 'jdread-20261020.json', bytes: 1234, at: '2026-10-20T04:00:00.000Z' } }),
    read: async name => (name === 'jdread-20261020.json' ? Buffer.from('{"ok":1}') : null)
  }
});
const bst = await WORKER.fetch(new Request('https://w.dev/api/backup/status', { headers: { 'x-admin-token': 'test-token' } }), backupEnv, ctx);
ok(bst.status === 200 && (await bst.json()).available === true, '绑定 BACKUP 后返回状态');
const brun = await WORKER.fetch(new Request('https://w.dev/api/backup/run', { method: 'POST', headers: { 'x-admin-token': 'test-token', 'content-type': 'application/json' }, body: '{}' }), backupEnv, ctx);
ok(brun.status === 200 && (await brun.json()).ok === true, '手动备份可用');
const bdl = await WORKER.fetch(new Request('https://w.dev/api/backup/download?name=jdread-20261020.json', { headers: { 'x-admin-token': 'test-token' } }), backupEnv, ctx);
ok(bdl.status === 200 && (await bdl.text()).length > 0, '备份文件可下载');
const bbad = await WORKER.fetch(new Request('https://w.dev/api/backup/download?name=../config', { headers: { 'x-admin-token': 'test-token' } }), backupEnv, ctx);
ok(bbad.status === 400, '备份下载拒绝路径穿越');


console.log('\n== 坏 KV / 坏请求 / 并发');
const mkEnv = () => ({ DB: memKV(), ADMIN_TOKEN: 'test-token', ASSETS });
const eBadCfg = mkEnv();
await eBadCfg.DB.put('config', '{"quota": [');
const bc = await WORKER.fetch(new Request('https://w.dev/api/config', { headers: { 'x-admin-token': 'test-token' } }), eBadCfg, ctx);
const bcj = await bc.json();
ok(bc.status === 200 && Array.isArray(bcj.quota) && bcj.lock, '损坏的 config 落回默认值而不是 500');

const eBadSnap = mkEnv();
await eBadSnap.DB.put('snapshot', '{"bands": [');
const bs = await WORKER.fetch(new Request('https://w.dev/screen.json'), eBadSnap, ctx);
const bsj = await bs.json();
ok(bs.status === 200 && Array.isArray(bsj.bands) && bsj.bands.length > 0, '损坏的快照会重建出屏而不是 500');
ok(JSON.parse(await eBadSnap.DB.get('snapshot')).contentHash === bsj.contentHash, '重建后的快照已写回 KV');

const mal = await WORKER.fetch(new Request('https://w.dev/api/config', {
  method: 'POST', headers: { 'x-admin-token': 'test-token', 'content-type': 'application/json' }, body: '{"quota": ['
}), env, ctx);
ok(mal.status === 400, '坏 JSON 返回 400 而不是 500：' + mal.status);

const badProv = await req('/api/providers/test', post('/api/providers/test', { name: '没有 id' }));
ok(badProv.status === 400 && /id/.test(badProv.json.error), 'Provider 草稿缺 id 时明确 400：' + badProv.json.error);
const badProbe = await WORKER.fetch(new Request('https://w.dev/api/quota/probe', {
  method: 'POST', headers: { 'x-admin-token': 'test-token', 'content-type': 'application/json' }, body: 'not-json'
}), env, ctx);
ok(badProbe.status === 400, '额度探测的坏 JSON 返回 400');


console.log('\n== 其他');
ok((await req('/health')).json.ok === true, '/health');
ok((await req('/nope')).status === 404, '未知路径 404');
ok((await req('/admin')).status === 401, '配置页本身也要口令');
const page = await req('/admin?t=test-token');
ok(page.body.indexOf('stub') > 0, '口令通过后由 Assets 吐出配置页');
ok(page.headers.get('cache-control') === 'no-store', '配置页不缓存');
const noAssets = await WORKER.fetch(new Request('https://w.dev/admin?t=t'), { DB: memKV(), ADMIN_TOKEN: 't' }, ctx);
ok(noAssets.status === 500, '漏配 [assets] 时明确报错而不是白屏');
ok((await WORKER.fetch(new Request('https://w.dev/api/config'), { DB: memKV(), ADMIN_TOKEN: '' }, ctx)).status === 401, '忘记配口令时后台默认锁死');
const openEnv = { DB: memKV(), ADMIN_TOKEN: '', ADMIN_OPEN: '1' };
ok((await WORKER.fetch(new Request('https://w.dev/api/config'), openEnv, ctx)).status === 200, '显式 ADMIN_OPEN=1 才允许无口令自测');

console.log(fail === 0 ? '\nworker: fail=0' : '\nworker: FAIL=' + fail);
process.exit(fail ? 1 : 0);
