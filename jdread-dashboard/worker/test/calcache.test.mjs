// 单向历预取缓存的回归测试：占位图判别、真图入库、批次节流、取图 round-trip。
// 用假 fetch 模拟站点"提前放图、未来几天还是上一张的复制品"这个真实行为。
import { prefetchCalendar, listRealDays, getCalBytes, dkAdd, calKey, hashBytes, auditCalendar, calWarnOf, putCalOverride, delCalDay, calDays, calMeta, calVers } from '../src/calcache.js';

let fail = 0;
function ok(c, m) { console.log((c ? 'OK   ' : 'FAIL ') + m); if (!c) fail++; }

// 假 KV：只存字符串，和 dev 桩口径一致
function fakeDB() {
  const m = new Map();
  return {
    _m: m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); }
  };
}

const DAY = 86400000;
const today = 20261019;
const baseMs = Date.UTC(2026, 9, 19, 4, 0, 0); // 北京 10/19

// 造一张"够大且带 JPEG 魔数"的图；dayBytes(seed) 让不同内容字节不同、同 seed 完全一致
function img(bytesLen, tag) {
  const u = new Uint8Array(bytesLen);
  u[0] = 0xff; u[1] = 0xd8;
  for (let i = 2; i < bytesLen; i++) u[i] = (tag * 31 + i * 7) & 0xff;
  return u;
}

// 站点模拟器：<= lead 的天有自己独立的真图；> lead 的天返回 lead 那天的复制品（占位）
let fetchCount = 0;
let fetchLog = [];
function serveSite(lead) {
  fetchCount = 0; fetchLog = [];
  globalThis.fetch = async (url) => {
    fetchCount++;
    const mm = String(url).match(/\/(\d{4})\/(\d{4})\.jpg/);
    const dk = Number(mm[1] + mm[2]);
    fetchLog.push(dk);
    const eff = dk <= lead ? dk : lead; // 未上线的天 = 复制最近一张真图
    const bytes = img(9000, eff);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => bytes.buffer
    };
  };
}

function ctx(nowMs, todayDk) {
  return {
    nowMs, today: todayDk,
    template: 'https://img.example.com/Public/uploads/Download/{{year}}/{{mmdd}}.jpg',
    ahead: 7, everyDays: 5, timeoutMs: 12000
  };
}

const env = { DB: fakeDB() };

// —— 第 1 批：站点真图只到 10/24，10/25 起是占位 ——
serveSite(20261024);
const r1 = await prefetchCalendar(env, ctx(baseMs, today));
const real1 = await listRealDays(env);
ok(r1.ok && !r1.failed, '批次1 无上游失败');
ok(real1.length === 6, '批次1 认出 6 张真图（19..24），第 7 天是占位 → 得 ' + real1.length);
ok(!real1.includes('20261025'), '批次1 不把占位日 10/25 当真图');
ok(fetchCount === 7, '批次1 逐日探一次，共 7 个上游请求 → 得 ' + fetchCount);
// 占位日只记哈希、不存 b64
const ph = JSON.parse(await env.DB.get(calKey('20261025')));
ok(ph && ph.real === false && !ph.b64, '占位日存 real:false 且不占 KV 体积（无 b64）');
// round-trip：某天真图能取回原始字节
const hit24 = await getCalBytes(env, '20261024');
ok(hit24 && hit24.bytes.length === 9000 && hit24.bytes[0] === 0xff, '取回 10/24 真图字节');

// —— 节流：nextBatch 没到，第二次调用一个请求都不发 ——
serveSite(20261024);
const c0 = fetchCount;
const r2 = await prefetchCalendar(env, ctx(baseMs + 60000, today));
ok(r2.skipped === true, '窗口内重复调用被 nextBatch 跳过');
ok(fetchCount === c0, '跳过的这次没发任何上游请求');

// —— 第 2 批：时间推过 nextBatch，站点把 10/25 也正式上线（且是独立新图） ——
// 站点 lead 现在到 10/25；但注意 10/25 若仍是 10/24 的复制，应继续判占位
serveSite(20261025);
const r3 = await prefetchCalendar(env, ctx(baseMs + 6 * DAY, today));
const real3 = await listRealDays(env);
ok(real3.includes('20261025'), '站点正式上线 10/25 后，复核把它转正');
// 已缓存的 19..24 不该被重复请求，只有占位的 25 和之后的 26/27 被再探
const reqd = fetchLog.filter(d => d < 20261025);
ok(reqd.length === 0, '已存真图（19..24）这批一个都不再敲上游');

// —— 占位误判防护：假设某天站点偷懒，未来 3 天全复制同一张，都该判占位 ——
const env2 = { DB: fakeDB() };
serveSite(20261020); // 只有 19、20 是真图，21..25 全是 20 的复制
const r4 = await prefetchCalendar(env2, ctx(baseMs, today));
const real4 = await listRealDays(env2);
ok(real4.join(',') === '20261019,20261020', '连续占位只认到第一张分叉前（19,20） → 得 ' + real4.join(','));

// —— dkAdd 纯日期加减跨月跨年 ——
ok(dkAdd(20261019, 7) === 20261026, 'dkAdd +7 天');
ok(dkAdd(20261231, 1) === 20270101, 'dkAdd 跨年末');
ok(dkAdd(20260301, -1) === 20260228, 'dkAdd 跨到 2 月');

// ============ 2026-10-29 实踩的两个坑：今天槽位喂昨天那张 + 只报不改的自检 ============

// ① i==0（今天）前面没有"已知真图"可比，不垫昨天的哈希就永远判不出占位。
//    这里把昨天预置成真图，站点把那张复制进今天槽位，今天必须落成 real:false。
{
  const envA = { DB: fakeDB() };
  const yBytes = img(9000, 20261018);
  await envA.DB.put(calKey(20261018), JSON.stringify({
    dk: 20261018, real: true, hash: hashBytes(yBytes), kind: 'image/jpeg', size: yBytes.length, b64: 'x', up: 1
  }));
  serveSite(20261018); // 19 号往后全是 18 号的复制品
  await prefetchCalendar(envA, ctx(baseMs, 20261019));
  const e = JSON.parse(await envA.DB.get(calKey(20261019)));
  ok(e && e.real === false, '今天槽位=昨天复制品 → 预取阶段就判占位（不再当真图入库）');
  ok((await getCalBytes(envA, 20261019)) === null, '判成占位的今天取不到字节');
}

// ② 自检：重复 → 告警；同一天再调最多一次回源；跨天重算；正常日清掉；缺卡也报；只报不改。
{
  const envB = { DB: fakeDB() };
  serveSite(20261018);
  await putCalOverride(envB, 20261018, img(9000, 20261018), 'image/jpeg', '昨天');
  const w1 = await auditCalendar(envB, ctx(baseMs, 20261019));
  ok(/逐字节相同/.test(w1.warn) && w1.day === 20261019, '今天与昨天逐字节相同 → 报缺卡告警');
  ok(await getCalBytes(envB, 20261019) === null, '自检只报不改：没偷偷给今天写图');
  const c1 = fetchCount;
  const w2 = await auditCalendar(envB, ctx(baseMs + 60000, 20261019));
  // 门控在下同比对指纹之前会重取一次今天这张（用来捕捉"卡晚上线"），
  // 所以同一天重进是"最多一次回源"，不是零次；超过一次就说明门控失效、在重复做全量自检。
  ok(w2.warn === w1.warn && fetchCount - c1 <= 1, '同一天重复调用最多一次回源，且告警结论不变');
  const seen = await calWarnOf(envB, 20261019);
  ok(seen.warn === w1.warn && seen.day === 20261019 && seen.fixed === false, 'calWarnOf 读到告警且未标记已纠正');
  // 人工把真图塞进今天 → fixed 变 true，告警原文保留（改了也别把提示抹掉）
  await putCalOverride(envB, 20261019, img(9000, 20261019), 'image/jpeg', '后台人工覆盖');
  const seen2 = await calWarnOf(envB, 20261019);
  ok(seen2.fixed === true && seen2.warn === w1.warn, '覆盖后显示"已纠正"，告警原文不丢');
  ok((await getCalBytes(envB, 20261019)).bytes.length === 9000, '覆盖的字节能按 /card.jpg 取回');
  // 站点正常出图的那天：告警应被清空
  const envC = { DB: fakeDB() };
  serveSite(20261020);
  const w3 = await auditCalendar(envC, ctx(baseMs + 2 * DAY, 20261020));
  ok(w3.warn === '' && w3.day === 0, '今天内容与昨天不同 → 正常日不报');
  // 今天根本取不到
  const envD = { DB: fakeDB() };
  globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) });
  const w4 = await auditCalendar(envD, ctx(baseMs, 20261019));
  ok(/取不到/.test(w4.warn), '今天槽位取不到也报（404/非图都算缺卡）');
}

// ③ 卡晚上线：早上的"缺卡"不能留到下午 —— 同一天重进必须发现指纹变了
{
  const envE = { DB: fakeDB() };
  serveSite(20261018);
  await putCalOverride(envE, 20261018, img(9000, 20261018), 'image/jpeg', '昨天');
  const a1 = await auditCalendar(envE, ctx(baseMs, 20261019));
  ok(/逐字节相同/.test(a1.warn), '早班自检：今天还是昨天的复制品 → 报缺卡');
  serveSite(20261019); // 源站把真卡补上了
  const c2 = fetchCount;
  const a2 = await auditCalendar(envE, ctx(baseMs + 2 * 3600000, 20261019));
  ok(a2.warn === '' && fetchCount > c2, '同日真卡补上线：重取指纹当场清掉早上的告警');
  const seenE = await calWarnOf(envE, 20261019);
  ok(seenE.warn === '' && seenE.day === 0, '后台读到的告警同步消失');
}

// ③ 人工覆盖必须扛得住后续批次，且撤销后回到源站口径。
{
  const envE = { DB: fakeDB() };
  const b24 = img(9000, 20261024);
  await putCalOverride(envE, 20261024, b24, 'image/jpeg', '后台人工覆盖');
  ok((await listRealDays(envE)).includes('20261024'), '覆盖当天就进离线清单（不等下一批次）');
  serveSite(20261024);
  await prefetchCalendar(envE, ctx(baseMs, 20261024));
  const after = JSON.parse(await envE.DB.get(calKey(20261024)));
  ok(after.manual === true && after.real === true, '批次不会把人工覆盖冲成占位/真图');
  ok(fetchLog.indexOf(20261024) === -1, '已覆盖的今天不再敲上游');
  const rows = await calDays(envE, 20261023, 3);
  ok(rows.length === 3 && rows[1].dk === '20261024' && rows[1].state === 'manual', 'calDays 标出人工覆盖');
  ok(rows[0].state === 'none' && rows[2].state === 'placeholder', 'calDays 区分无缓存/占位（占位不算到手）');
  const m = await calMeta(envE);
  ok(m.nextBatch > 0 && m.realDays.includes('20261024'), 'calMeta 给出批次节奏与离线清单');
  // 设备靠这张表决定某天要不要重下：覆盖/批次/撤销都必须让它同步变号
  const v1 = await calVers(envE, 20261024);
  ok(v1['20261024'] === hashBytes(b24), '人工覆盖写进按天版本表');
  ok(v1['20261025'] && v1['20261025'] === v1['20261024'], '占位日也带版本（同一张图 = 同一个号）');
  await delCalDay(envE, 20261024);
  ok((await getCalBytes(envE, 20261024)) === null, '撤销后那一格被删干净');
  ok(!(await calVers(envE, 20261024))['20261024'], '撤销后版本表里也去掉，设备下次按新内容重下');
  ok(!(await listRealDays(envE)).includes('20261024'), '撤销后从离线清单摘除，下一批重按源站判');
}

// ④ 撤销要立刻按源站补回这一格，不能空到下一次批次（最远 5 天后设备无图可取）
{
  const envG = { DB: fakeDB() };
  serveSite(20261024);
  await prefetchCalendar(envG, ctx(baseMs, 20261019));
  await putCalOverride(envG, 20261024, img(9000, 777), 'image/jpeg', '人工');
  fetchLog = [];
  const g1 = await delCalDay(envG, 20261024, ctx(baseMs, 20261019));
  ok(g1.reprobe === 'real', '撤销后重取源站：这天有独立内容 → 当真图收回');
  ok(fetchLog.length === 1 && fetchLog[0] === 20261024, '重取只敲这一格一次，不重跑整批');
  ok((await getCalBytes(envG, 20261024)) !== null, '重取到的图当场可取，不用等批次');
  ok((await calVers(envG, 20261019))['20261024'] === hashBytes(img(9000, 20261024)), '版本表回到源站口径');
  ok((await listRealDays(envG)).includes('20261024'), '离线清单把这天请回来');
  // 25 号在源站上是 24 号的逐字节复制（还没真正上线），重取也必须判占位
  const g2 = await delCalDay(envG, 20261025, ctx(baseMs, 20261019));
  ok(g2.reprobe === 'placeholder', '重取撞上"和昨天一模一样"仍判占位，不冒充到手');
  ok((await getCalBytes(envG, 20261025)) === null && (await calVers(envG, 20261019))['20261025'], '占位：不存图，但版本表照记');
  const g1b = await delCalDay(envG, 20261024, ctx(baseMs, 20261019));
  ok(g1b.reprobe === 'real', '同一格反复撤销+重取结果自洽（幂等）');
  globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) });
  const g3 = await delCalDay(envG, 20261021, ctx(baseMs, 20261019));
  ok(g3.reprobe === 'miss' && (await getCalBytes(envG, 20261021)) === null, '重取 404：保持空并把原因带回后台，不写脏条目');
  const metaG = JSON.parse(await envG.DB.get('calcache:meta'));
  ok(!metaG.auditDay, '撤销后自检门打开，下一轮 cron 按源站现状重算告警');
}

// ⑤ 版本表的裁剪参照日必须是"今天"：远期覆盖/撤销不能把最近一周的版本裁没
{
  const envH = { DB: fakeDB() };
  const nowCn = new Date(Date.now() + 8 * 3600000);
  const rt = nowCn.getUTCFullYear() * 10000 + (nowCn.getUTCMonth() + 1) * 100 + nowCn.getUTCDate();
  globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) });
  const bToday = img(9000, 555);
  await putCalOverride(envH, rt, bToday, 'image/jpeg', '人工');
  await putCalOverride(envH, dkAdd(rt, 20), img(9000, 556), 'image/jpeg', '人工');
  ok((await calVers(envH, rt))[String(rt)] === hashBytes(bToday), '覆盖远期那格后，今天的版本还在');
  await delCalDay(envH, dkAdd(rt, 20), ctx(baseMs, rt));
  const vh = await calVers(envH, rt);
  ok(vh[String(rt)] === hashBytes(bToday), '撤销 +20 天那格后，今天的版本还在（设备才不会整周重下）');
  ok((await getCalBytes(envH, dkAdd(rt, 20))) === null, '撤销的那格图删干净');
}

// —— 源站"这天还没放"（404）不等于上游在抖，更不能就此收手 ——
{
  const envF = { DB: fakeDB() };
  fetchLog = [];
  globalThis.fetch = async (url) => {
    const mm = String(url).match(/\/(\d{4})\/(\d{4})\.jpg/);
    const dk = Number(mm[1] + mm[2]);
    fetchLog.push(dk);
    if (dk >= 20261026) return { ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    const b = img(9000, dk);
    return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => b.buffer };
  };
  const c12 = ctx(baseMs, 20261019);
  c12.ahead = 12;
  const rf = await prefetchCalendar(envF, c12);
  ok(rf.ok && !rf.failed, '未来某天 404 = 站点还没放这张，不标记成上游故障');
  const mf = await calMeta(envF);
  ok(mf.nextBatch - mf.lastRun === 24 * 3600, '12 天窗口只攒到 7 天（前沿外那几天还是空的）→ 每天补一轮');
  ok(mf.misses === 5 && rf.misses === 5, '5 天 404 记成 misses（不是故障数） → 得 ' + mf.misses);
  ok(mf.frontier === 20261025 && rf.frontier === 20261025, 'frontier = 这批拿到的最后一天 → 得 ' + mf.frontier);
}

// —— 源站提前把整批图放上网（实体版提前一年开卖）：窗口要开大，中间的洞不能挡住后面 ——
// 2026-11-06 实测：1106..1205 全是 200、1206 起 404，而 1104 至今仍是 404。
// 老规则（7 天窗 + 首个 404 就 break）会把 20 多张早就存在的图全挡在门外。
{
  const envW = { DB: fakeDB() };
  globalThis.fetch = async (url) => {
    const mm = String(url).match(/\/(\d{4})\/(\d{4})\.jpg/);
    const dk = Number(mm[1] + mm[2]);
    fetchLog.push(dk);
    // 前沿 = 20261205；1104 是源站自己漏放的一天（永远 404，不会回填）
    if (dk === 20261104 || dk > 20261205) return { ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    const b = img(9000, dk);
    return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => b.buffer };
  };
  fetchLog = [];
  const w31 = ctx(Date.UTC(2026, 10, 3, 4, 0, 0), 20261103);
  w31.ahead = 31;
  const rw = await prefetchCalendar(envW, w31);
  const mw = await calMeta(envW);
  ok(rw.ok && !rw.failed, '洞 + 前沿都只算"站点没放"，不是上游故障');
  ok(mw.realDays.length === 30, '今天+30 天里除 1104 外全部到手（老规则只能拿到 1 天） → 得 ' + mw.realDays.length);
  ok(!mw.realDays.includes('20261104'), '漏放的那天保持没有，不拿别人的图冒充');
  ok(mw.realDays.includes('20261203'), '跨过 1104 那个洞，后面的天照样进缓存');
  ok(mw.frontier === 20261203 && mw.misses === 1, 'frontier/misses 如实反映这批的战果');
  ok(mw.nextBatch - mw.lastRun === 24 * 3600, '31 天窗口只攒到 30 天（1104 那个洞）→ 每天补一轮');
  ok(fetchLog.length === 31, '31 天窗逐日一次 → 得 ' + fetchLog.length);
  // 前沿正好在窗口末尾（生产配置就是 ahead=30、前沿=今天+29）：整窗攒满 → 歇回 everyDays
  fetchLog = [];
  const wOut = ctx(Date.UTC(2026, 10, 6, 4, 0, 0), 20261106);
  wOut.ahead = 30;
  const rw2 = await prefetchCalendar(envW, wOut);
  ok(fetchLog.join(',') === '20261204,20261205',
    '缓存里已有的 1106..1203 零请求，只补窗口新暴露的两天，前沿外一次都不敲 → 得 ' + fetchLog.join(','));
  ok(rw2.frontier === 20261205, '前沿报成 12-05，后台一眼能分清"我没抓到"还是"站点没放"');
  const mw2 = await calMeta(envW);
  ok(mw2.realDays.length === 30, '整窗 30 天全部到手 → 得 ' + mw2.realDays.length);
  ok(mw2.nextBatch - mw2.lastRun === 5 * 86400, '窗口攒满 → 回到 everyDays 节奏，不天天敲站点');
  // 完全越过前沿：连吃 6 个 404 就收手，剩下 24 天一次都不敲
  fetchLog = [];
  const wFar = ctx(Date.UTC(2026, 10, 26, 4, 0, 0), 20261226);
  wFar.ahead = 30;
  const rw3 = await prefetchCalendar(envW, wFar);
  ok(rw3.ok && !rw3.failed && fetchLog.length === 6, '整窗都在前沿外 → 连吃 6 个 404 就收手，不再敲第 7 次 → 得 ' + fetchLog.length);
  ok(rw3.frontier === 0, '一张独立真图都没拿到时前沿记 0，后台显示"源站未来一张都没放"');
}

// —— 缺口就在今天：源站只提前放两三天，死等 5 天会让后台连着几天"无缓存" ——
// 2026-11-05 实踩：11-04 那批 i=0 就撞上 404，下一批被排到 11-09，而 11-05/11-06 早已上线。
{
  const envG = { DB: fakeDB() };
  globalThis.fetch = async (url) => {
    const mm = String(url).match(/\/(\d{4})\/(\d{4})\.jpg/);
    const dk = Number(mm[1] + mm[2]);
    if (dk >= 20261105) return { ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
    const b = img(9000, dk);
    return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => b.buffer };
  };
  const rg = await prefetchCalendar(envG, ctx(Date.UTC(2026, 10, 5, 4, 0, 0), 20261105));
  ok(rg.ok && !rg.failed, '今天就是缺口：仍不算上游故障');
  const mg = await calMeta(envG);
  ok(mg.nextBatch - mg.lastRun === 24 * 3600, '离线覆盖 0 天 < everyDays → 一天后复核，不等 5 天');
  ok(mg.realDays.length === 0, '这天源站还没放，不写进离线清单');
  // 占位同样算缺口：源站把昨天复制进今天/明天，只有今天有独立图 → 覆盖 1 天，也要提前复核
  const envP = { DB: fakeDB() };
  serveSite(20261105); // 11-05 是自己的图，11-06 起全是 11-05 的复制品
  await putCalOverride(envP, 20261105, img(9000, 20261105), 'image/jpeg', '占位用例');
  await prefetchCalendar(envP, ctx(Date.UTC(2026, 10, 5, 4, 0, 0), 20261105));
  const mp = await calMeta(envP);
  ok(mp.nextBatch - mp.lastRun === 24 * 3600, '覆盖 1 天 < everyDays → 同样一天后复核');
  ok(mp.realDays.join(',') === '20261105', '只有独立真图那天进清单 → 得 ' + mp.realDays.join(','));
  // 窗口没到、但存储的节奏比"当前覆盖该有的"还长（旧版本写的 5 天 / 跨天后覆盖缩水）→ 当场复核
  const rawP = JSON.parse(await envP.DB.get('calcache:meta'));
  rawP.nextBatch = rawP.lastRun + 5 * 86400;
  await envP.DB.put('calcache:meta', JSON.stringify(rawP));
  fetchLog = [];
  const t8 = Date.UTC(2026, 10, 5, 8, 0, 0);
  const rc = await prefetchCalendar(envP, ctx(t8, 20261105));
  ok(!rc.skipped && fetchLog.length > 0, 'nextBatch 比当前覆盖该有的节奏还长 → 不等它，立即复核一次');
  ok((await calMeta(envP)).nextBatch - (await calMeta(envP)).lastRun === 24 * 3600, '复核后按新节奏重新排班');
  // 节奏正常时窗口依然生效：一分钟后再调，一个请求都不发
  fetchLog = [];
  const rs = await prefetchCalendar(envP, ctx(t8 + 60000, 20261105));
  ok(rs.skipped === true && fetchLog.length === 0, '节奏与覆盖相配时窗口照旧，重复调用零请求');
}

// —— 自检探到"今天这张已独立上线"要当场落盘：批次最远 5 天后才到，后台不能一直无缓存 ——
{
  const envQ = { DB: fakeDB() };
  serveSite(20261104); // 昨天有图，今天（11-05）源站已经换成独立新卡
  await prefetchCalendar(envQ, ctx(Date.UTC(2026, 10, 4, 4, 0, 0), 20261104));
  const before = await getCalBytes(envQ, 20261105);
  ok(before === null, '批次窗口内今天还没进缓存（起点是昨天那轮）');
  serveSite(20261105);
  fetchLog = [];
  const aq = await auditCalendar(envQ, ctx(Date.UTC(2026, 10, 5, 4, 0, 0), 20261105));
  ok(aq.warn === '' && aq.day === 0, '今天内容与更早几天都不同 → 不报缺卡');
  const q = await getCalBytes(envQ, 20261105);
  ok(q && q.bytes.length === 9000 && q.bytes[0] === 0xff, '自检把迟到上线的当天真卡当场收进缓存');
  ok((await listRealDays(envQ)).includes('20261105'), '收图同时进离线清单（设备才会预下载）');
  const vq = await calVers(envQ, 20261105);
  ok(vq['20261105'] === hashBytes(img(9000, 20261105)), '版本表里今天那格是源站这张的指纹');
  ok((await calDays(envQ, 20261105, 1))[0].state === 'real', '后台按天清单从"无缓存"变成真图');
  fetchLog = [];
  const aq2 = await auditCalendar(envQ, ctx(Date.UTC(2026, 10, 5, 8, 0, 0), 20261105));
  ok(aq2.warn === '' && fetchLog.length === 0, '落盘后同一天再自检读 KV，一个上游请求都不发');
}

// —— 装上新版（窗口 30 天）后，旧版按"覆盖 7 天"排下的 5 天班必须当场作废 ——
// 否则云端换完包还要干等到下周，用户要的"多攒几张"一条都补不上（2026-11-06 部署现场）。
{
  const envUp = { DB: fakeDB() };
  const lastRun = Math.floor(Date.UTC(2026, 10, 6, 4, 0, 0) / 1000);
  const seeded = [];
  for (let i = 0; i < 7; i++) seeded.push(String(dkAdd(20261106, i)));
  await envUp.DB.put('calcache:meta', JSON.stringify({
    nextBatch: lastRun + 5 * 86400, lastRun: lastRun, realDays: seeded,
    failed: false, err: '', hashes: {}
  }));
  serveSite(20261205); // 前沿正好 = 今天+29
  fetchLog = [];
  const ru = await prefetchCalendar(envUp, Object.assign(ctx(baseMs, 20261106), { nowMs: (lastRun + 3600) * 1000, ahead: 30 }));
  ok(!ru.skipped && fetchLog.length > 0, '旧排班比"当前窗口该有的节奏"还长 → 不等它，当场补满整窗');
  ok((await calMeta(envUp)).realDays.length === 30, '补完后离线可取 = 整窗 30 天');
  ok((await calMeta(envUp)).nextBatch - (await calMeta(envUp)).lastRun === 5 * 86400, '攒满后才排回 5 天一轮');
}

// —— 传输层炸了才叫抖动：短间隔整窗重试 ——
{
  const envT = { DB: fakeDB() };
  globalThis.fetch = async () => { throw new Error('socket hang up'); };
  const rt = await prefetchCalendar(envT, ctx(baseMs, 20261019));
  ok(!rt.ok && rt.failed, 'socket 级失败仍按上游抖动处理');
  const mt = await calMeta(envT);
  ok(mt.nextBatch - mt.lastRun === 6 * 3600, '抖动时 6 小时后重试，而不是等 5 天');
}

console.log('\ncalcache: fail=' + fail);
if (fail) process.exit(1);
