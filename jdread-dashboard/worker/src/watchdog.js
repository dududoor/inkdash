// 聚合挂死的判死逻辑。单独成模块、写成纯函数，是因为这套判断必须在没有网络、
// 没有真进程的条件下被测到（dev-server 是入口脚本，import 它就把 HTTP 服务起起来了）。
//
// 起因（2026-10-30 实测）：某一轮 cron 里有个 await 永不落地——进程活着、HTTP 照常应答、
// 上游连接一个都不剩，但快照锁是条 promise 链，之后每轮聚合和每次手动刷新全排在它后面。
// 表现就是屏上日期冻在前一天，而且除了重启没有别的出路。所以进程必须学会自己认死。

export const WD = {
  graceSec: 180,      // 冷启动宽限：别和启动那一轮聚合抢着下结论
  pokeGapSec: 300,    // 两次「补敲一轮聚合」之间至少隔 5 分钟
  maxPokes: 2,        // 补敲两次还是不新鲜 = 内部真的卡住了，不再是"只是错过一轮"
  holdKillSec: 480,   // 单轮持锁超过 8 分钟：正常一轮 4~14 秒，基本不可能自己回来
  deadProbe: 3        // 探针连续 3 次无应答（每 60 秒一次）= 事件循环整个卡死
};

/**
 * @param health  /api/health 的 JSON；null = 拿不到（进程内调用超时或异常）
 * @param st      上一次的 {lastPokeSec, pokes, failStreak}
 * @param nowSec  当前秒级时间戳
 * @param upSec   进程已存活秒数
 * @returns {{action:'ok'|'poke'|'kill', why:string, st:object}}
 */
export function watchdogAct(health, st, nowSec, upSec) {
  const s = {
    lastPokeSec: Number(st && st.lastPokeSec) || 0,
    pokes: Number(st && st.pokes) || 0,
    failStreak: Number(st && st.failStreak) || 0
  };
  const ok = why => ({ action: 'ok', why: why, st: s });
  if (upSec < WD.graceSec) return ok('启动宽限中（' + upSec + 's）');

  if (!health) {
    s.failStreak++;
    if (s.failStreak >= WD.deadProbe) {
      return { action: 'kill', why: '探针连续 ' + s.failStreak + ' 次无应答，事件循环疑似卡死', st: s };
    }
    return ok('探针无应答 ' + s.failStreak + '/' + WD.deadProbe);
  }
  s.failStreak = 0;

  const limit = Number(health.staleLimitSec) || 25 * 60;
  const age = Number(health.ageSec);
  if (age >= 0 && age <= limit) {
    s.pokes = 0;
    return ok('快照新鲜（' + age + 's，dayKey=' + health.dayKey + '）');
  }

  const hold = health.hold;
  if (hold && Number(hold.sec) >= WD.holdKillSec) {
    return {
      action: 'kill',
      why: '聚合轮 ' + (hold.label || '?') + ' 持锁 ' + hold.sec + 's 未放手，排队 ' + (health.queued || 0) + ' 轮',
      st: s
    };
  }
  // 没有持锁者却陈旧：多半是休眠错过几轮，先补敲，别急着自杀
  if (s.pokes >= WD.maxPokes) {
    return { action: 'kill', why: '补敲 ' + s.pokes + ' 次仍无新鲜快照（ageSec=' + age + '）', st: s };
  }
  if (nowSec - s.lastPokeSec < WD.pokeGapSec) {
    return ok('等上一次补敲落地（' + (nowSec - s.lastPokeSec) + 's 前）');
  }
  s.pokes++;
  s.lastPokeSec = nowSec;
  return { action: 'poke', why: '快照已 ' + age + 's 没更新（无持锁者）→ 补敲第 ' + s.pokes + ' 次', st: s };
}
