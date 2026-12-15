// 额度 Provider：manual 手填、JSON 抓取、探测用的叶子路径摊平。
// 跑法：node test/quota.test.mjs

let fail = 0;
function ok(cond, msg) {
  if (!cond) { fail++; console.log('  FAIL ' + msg); } else console.log('  ok   ' + msg);
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

const { collectQuota, leafPaths, probeQuota } = await import('../src/quota.js');
const { normalize } = await import('../src/config.js');

const base = extra => Object.assign({ quotaVisible: 3, quotaRotateEveryMin: 10 }, extra);

/* —— manual —— */
{
  const r = await collectQuota(base({ quota: [
    { id: 'm1', name: '手填', type: 'manual', on: true, unit: '次', used: 120, total: 500, resetAt: '每月1日' }
  ] }), Date.now());
  const row = r.rows[0];
  ok(!row.err, 'manual 不该报错：' + row.err);
  ok(row.used === 120 && row.total === 500 && row.left === 380, 'manual 就是照搬填的数，不做任何加工');
  ok(row.pct === 76, 'pct 按剩余算：380/500=76%');
}
{
  const r = await collectQuota(base({ quota: [{ id: 'm2', type: 'manual', on: true, used: 3 }] }), Date.now());
  ok(!!r.rows[0].err, 'manual 不填总额度要判失败（屏上会走旧值而不是显示 0）');
}
{
  const r = await collectQuota(base({ quota: [{ id: 'm3', type: 'manual', on: true, used: '1,200', total: '5,000' }] }), Date.now());
  ok(r.rows[0].left === 3800, '带千分位字符串也能算：5000-1200=3800');
}
// demo 与 manual 的区别必须存在：demo 是同一天恒定、跨天会变的随机数
{
  const cfg = base({ quota: [{ id: 'd1', type: 'demo', on: true, total: 1000 }] });
  const a = (await collectQuota(cfg, Date.now())).rows[0].used;
  const b = (await collectQuota(cfg, Date.now())).rows[0].used;
  ok(a === b && a > 0 && a < 1000, 'demo 当天恒定且是编出来的数：' + a);
}

/* —— normalize —— */
{
  const c = normalize({ quota: [
    { id: 'x', type: 'manual', used: 7, total: 9 },
    { id: 'y', type: 'json', unitPath: 'a.b', resetAtPath: 'c', timeoutMs: 3000 },
    { id: 'z', type: '乱写的' }
  ] });
  ok(c.quota[0].type === 'manual' && c.quota[0].used === 7, 'normalize 要放行 manual 并带上 used');
  ok(c.quota[1].type === 'json' && c.quota[1].unitPath === 'a.b' && c.quota[1].timeoutMs === 3000,
    'unitPath/resetAtPath/timeoutMs 必须活过 normalize，否则后台填了等于没填');
  ok(c.quota[2].type === 'demo', '未知 type 退回 demo');
}

/* —— leafPaths —— */
{
  const j = {
    code: 0,
    data: {
      plan: { quota: { usedTokens: 183420, totalTokens: 1000000, unit: 'tokens', reset: '2026-11-01' } },
      items: [{ n: '1,234' }, { n: 5 }],
      empty: {}, list: [],
      'odd.key': 1,
      'has space': 2
    }
  };
  const { leaves, cut } = leafPaths(j);
  const at = p => leaves.find(l => l.path === p);
  ok(!cut, '小对象不该截断');
  ok(at('code').value === '0' && at('code').isNum, 'code 是数字');
  ok(at('data.plan.quota.usedTokens').isNum, '两层嵌套点号路径');
  ok(at('data.items.0.n').isNum, '数组下标要能摊出来，且带千分位的字符串算数字');
  ok(at('data.items.1.n').value === '5', '第二个元素下标是 1');
  ok(at('data.plan.quota.unit').isNum === false, '纯文本不该被标成数字');
  ok(at('data.plan.quota.reset').isNum === false, '"2026-11-01" 不能被判成额度数字，否则日期会占满候选表');
  ok(at('data.empty').value === '{}' && at('data.list').value === '[]', '空容器也要露一行，否则整条链看着像不存在');
  ok(at('data.odd.key').bad === true, '键名带点要标 bad（dig 按点切分会切错）');
  ok(at('data.has space').bad === true, '键名带空格也要标 bad');
  const big = leafPaths({ a: Array.from({ length: 400 }, (_, i) => i) }, 50);
  ok(big.leaves.length === 50 && big.cut, '超过 maxLeaves 要截断并告知');
}

/* —— probeQuota —— */
{
  let seen = null;
  globalThis.fetch = async (url, opt) => {
    seen = { url: String(url), headers: opt.headers, signal: !!opt.signal };
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ d: { used: 10, total: 100 } })
    };
  };
  const p = await probeQuota({
    url: 'https://api.x/v1/usage?day={{date}}',
    headers: { Authorization: 'Bearer t', 'User-Agent': 'Mozilla/5.0' }
  }, Date.now());
  ok(p.ok && p.leaves.length === 2, '探测成功要返回叶子清单');
  ok(/^https:\/\/api\.x\/v1\/usage\?day=\d{8}$/.test(p.url), 'URL 里的 {{date}} 要渲染掉：' + p.url);
  ok(seen.headers.Authorization === 'Bearer t', 'headers 要原样带上');
  ok(seen.headers['User-Agent'] === 'Mozilla/5.0', '用户在 Headers 里覆盖 UA 必须生效（默认 UA 会被 WAF 拦）');
  ok(seen.signal, '必须挂 AbortSignal，不然超时形同虚设');
}
{
  globalThis.fetch = async () => ({
    ok: false, status: 403, headers: { get: () => 'text/html' },
    text: async () => '<html>Forbidden</html>'
  });
  const p = await probeQuota({ url: 'https://api.x/usage' });
  ok(!p.ok && /HTTP 403/.test(p.error), '非 2xx 要把状态码报出来：' + p.error);
  ok(/Forbidden/.test(p.error), '失败时把响应开头带回来，好判断是没登录还是被 WAF 拦');
}
{
  globalThis.fetch = async () => ({
    ok: true, status: 200, headers: { get: () => 'text/html' },
    text: async () => '<!doctype html><html>登录</html>'
  });
  const p = await probeQuota({ url: 'https://api.x/usage' });
  ok(!p.ok && p.leaves.length === 0, '返回 HTML（登录页）要判失败而不是摊出空表');
  ok(/登录/.test(p.preview), '原文开头要带回去给人看');
}
{
  const p = await probeQuota({ url: 'file:///etc/passwd' });
  ok(!p.ok && /http\(s\)/.test(p.error), '非 http(s) 协议要直接拒：' + p.error);
}

/* —— 传输层失败要说清原因 —— */
// undici 把所有连不上都压成 "fetch failed"，界面上等于没报。这几条锁住翻译。
{
  const boom = (code, msg) => {
    globalThis.fetch = async () => { throw Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error(msg), { code }) }); };
    return probeQuota({ url: 'https://api.github.com/rate_limit' });
  };
  const a = await boom('ENOTFOUND', 'getaddrinfo ENOTFOUND api.github.com');
  ok(!a.ok && /api\.github\.com/.test(a.error) && /域名解析不出来/.test(a.error), 'DNS 失败要点名域名：' + a.error);
  const b = await boom('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:1');
  ok(!b.ok && /端口没监听/.test(b.error), '被拒连要给可执行的解释：' + b.error);
  const c = await boom('ECONNRESET', 'socket hang up');
  ok(!c.ok && /连接被重置/.test(c.error), '被掐断要说：' + c.error);
  const d = await boom('WEIRD_CODE', 'some raw text');
  ok(!d.ok && /WEIRD_CODE/.test(d.error) && /some raw text/.test(d.error), '没见过的 code 要把原始信息带回来而不是编一句：' + d.error);
}
{
  // 没有 cause 的裸错误不能套上"连不上"的说法
  globalThis.fetch = async () => { throw new Error('boom raw'); };
  const p = await probeQuota({ url: 'https://api.x/u' });
  ok(!p.ok && /boom raw/.test(p.error) && !/连不上/.test(p.error), '无 cause 时原样带回，不硬套文案：' + p.error);
}
{
  globalThis.fetch = (url, opt) => new Promise((resolve, reject) => {
    opt.signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
  });
  const p = await probeQuota({ url: 'https://api.x/u', timeoutMs: 200 });
  ok(!p.ok && /超时/.test(p.error) && /200ms/.test(p.error), '超时要报成超时并带上用的时限，而不是 AbortError：' + p.error);
}
{
  // 正文里带 aborted 的业务错误不能被翻译层二次改写
  globalThis.fetch = async () => ({
    ok: false, status: 500, headers: { get: () => 'text/plain' },
    text: async () => 'request aborted by upstream'
  });
  const p = await probeQuota({ url: 'https://api.x/u' });
  ok(!p.ok && /HTTP 500/.test(p.error) && !/连不上/.test(p.error), 'HTTP 状态码错误不能被误判成连不上：' + p.error);
}

/* —— json provider 与探测同一条出口 —— */
{
  let ua = '';
  globalThis.fetch = async (url, opt) => {
    ua = opt.headers['User-Agent'];
    return {
      ok: true, status: 200, headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ data: { used: 30, remain: 70 } })
    };
  };
  const r = await collectQuota(base({ quota: [
    { id: 'j1', name: 'J', type: 'json', on: true, url: 'https://api.x/u', usedPath: 'data.used', remainPath: 'data.remain' }
  ] }), Date.now());
  const row = r.rows[0];
  ok(!row.err && row.total === 100 && row.left === 70, '有已用+剩余要自动补出总额度');
  ok(ua === 'JDReadScreen/1.0', '不覆盖时仍用默认 UA');
}

console.log(fail === 0 ? '\nquota: fail=0' : '\nquota: FAIL=' + fail);
process.exit(fail ? 1 : 0);
