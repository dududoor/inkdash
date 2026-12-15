// 全站唯一入口。目录即路由，[[default]] 兜住所有路径。
// 定时任务这一版不挂 schedules，先手动/外部敲 /api/cron/tick 验证全链路，稳了再加回来。
import worker from './lib/worker/index.js';
import { makeEnv } from './lib/env.mjs';

const ctx = {
  waitUntil: p => { try { Promise.resolve(p).catch(() => { }); } catch (e) { /* 后台任务失败不影响出屏 */ } },
};

let lastCron = 0;
const CRON_COOLDOWN_MS = 5 * 60 * 1000;

export async function onRequest(context) {
  const req = context.request;
  const url = new URL(req.url);
  const env = await makeEnv(context);

  if (url.pathname === '/api/cron/tick') {
    if (Date.now() - lastCron < CRON_COOLDOWN_MS) {
      return new Response('刚跑过一轮', { status: 429 });
    }
    lastCron = Date.now();
    const t0 = Date.now();
    try {
      await worker.scheduled({ cron: 'edge-schedule' }, env, ctx);
      return new Response(JSON.stringify({ ok: true, ms: Date.now() - t0 }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: String((e && e.message) || e) }), {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
  }

  return worker.fetch(req, env, ctx);
}
