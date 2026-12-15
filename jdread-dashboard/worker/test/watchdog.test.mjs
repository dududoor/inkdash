import { watchdogAct, WD } from '../src/watchdog.js';

let fail = 0;
function ok(cond, msg) {
  if (!cond) { fail++; console.log('FAIL ' + msg); }
  else console.log('OK   ' + msg);
}

const T0 = 1793340000;
const fresh = { ageSec: 12, dayKey: '20261030', staleLimitSec: 1500, hold: null, queued: 0 };
const stale = extra => Object.assign({ ageSec: 4000, dayKey: '20261029', staleLimitSec: 1500, hold: null, queued: 0 }, extra);
const CLEAN = { lastPokeSec: 0, pokes: 0, failStreak: 0 };
const UP = 3600; // 默认已存活 1 小时，跳过启动宽限

// ① 正常态什么都别做
{
  const a = watchdogAct(fresh, CLEAN, T0, UP);
  ok(a.action === 'ok', '快照新鲜 → 不动作');
  const b = watchdogAct(fresh, CLEAN, T0, 5);
  ok(b.action === 'ok' && /宽限/.test(b.why), '启动宽限期内即使探针没结果也不下结论');
}

// ② 本次事故的真实形状：陈旧 + 某轮持锁不放 → 立刻判死，且要说清是谁
{
  const a = watchdogAct(stale({ hold: { label: 'rebuild:cron:dev-interval', sec: WD.holdKillSec }, queued: 7 }), CLEAN, T0, UP);
  ok(a.action === 'kill', '持锁超过 ' + WD.holdKillSec + 's → 判死');
  ok(/rebuild:cron/.test(a.why) && /排队 7/.test(a.why), '判死理由点名持锁轮次并带排队数：' + a.why);
}

// ③ 陈旧但没有持锁者 = 更可能是休眠错过，先补敲，补不动才死
{
  let st = CLEAN;
  const a = watchdogAct(stale({}), st, T0, UP); st = a.st;
  ok(a.action === 'poke' && st.pokes === 1, '陈旧且无持锁者 → 第一次补敲');
  const b = watchdogAct(stale({}), st, T0 + 60, UP);
  ok(b.action === 'ok' && /等上一次补敲/.test(b.why), '补敲间隔没到 → 不重复敲（' + b.why + '）');
  let c = watchdogAct(stale({}), st, T0 + WD.pokeGapSec, UP); st = c.st;
  ok(c.action === 'poke' && st.pokes === 2, '间隔到了还不新鲜 → 第二次补敲');
  const d = watchdogAct(stale({}), st, T0 + 2 * WD.pokeGapSec, UP);
  ok(d.action === 'kill' && /补敲 2 次/.test(d.why), '补敲 ' + WD.maxPokes + ' 次仍陈旧 → 判死');
  const e = watchdogAct(fresh, st, T0 + 2 * WD.pokeGapSec, UP);
  ok(e.action === 'ok' && e.st.pokes === 0, '补敲之后恢复新鲜 → 计数归零，不会攒着下次误杀');
}

// ④ 事件循环整个卡死：探针本身没应答，连续 N 次才算死（一次抖动不算）
{
  let st = CLEAN;
  for (let i = 1; i < WD.deadProbe; i++) {
    const a = watchdogAct(null, st, T0 + i * 60, UP); st = a.st;
    ok(a.action === 'ok' && st.failStreak === i, '探针无应答第 ' + i + ' 次 → 先观察');
  }
  const kill = watchdogAct(null, st, T0 + WD.deadProbe * 60, UP);
  ok(kill.action === 'kill' && /事件循环/.test(kill.why), '连续 ' + WD.deadProbe + ' 次无应答 → 判死');
  const back = watchdogAct(fresh, kill.st, T0 + 999, UP);
  ok(back.action === 'ok' && back.st.failStreak === 0, '探针恢复 → 失败计数清零');
}

// ⑤ 从来没有快照（全新部署）：不能一上来就自杀，得先给它补敲的机会
{
  const a = watchdogAct(stale({ ageSec: -1 }), CLEAN, T0, UP);
  ok(a.action === 'poke', 'ageSec=-1（还没有过快照）→ 先补敲而不是判死');
}

// ⑥ 纯函数不许改调用方传进来的状态
{
  const frozen = Object.freeze({ lastPokeSec: 0, pokes: 0, failStreak: 0 });
  let threw = '';
  try { watchdogAct(stale({}), frozen, T0, UP); } catch (e) { threw = String(e && e.message || e); }
  ok(threw === '', '传入冻结的旧状态也不会原地改写（' + threw + '）');
  ok(frozen.pokes === 0, '旧状态对象保持原值');
}

console.log('\nwatchdog: fail=' + fail);
if (fail) process.exit(1);
