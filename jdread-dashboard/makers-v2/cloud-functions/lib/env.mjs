// 给 worker 拼 env。缓存 store 实例：同一次调用里多次读写不该重复认证。
import { getStore } from './vendor/pages-blob.cjs';
import { kvFromStore } from './kv-blob.mjs';
import { assets } from './admin-html.mjs';

let dbPromise = null;
function db() {
  if (!dbPromise) {
    const local = globalThis.process && globalThis.process.env && globalThis.process.env.EDGEONE_BLOB_DIR;
    dbPromise = (async () => {
      if (local) {
        const { fileStore } = await import('./kv-file.mjs');
        return kvFromStore(fileStore(local));
      }
      // strong：传图后立刻打补丁读快照，读到 60 秒前的旧值就会把图吞掉
      return kvFromStore(getStore({ name: 'inkdash', consistency: 'strong' }));
    })();
  }
  return dbPromise;
}

export async function makeEnv(context) {
  // 两种来源都合并：Makers 的环境变量可能挂在 context.env，也可能只在 process.env。
  // 只读一边就会拿到空 ADMIN_TOKEN，症状是后台永远 401，而且看不出原因。
  const vars = Object.assign({},
    (globalThis.process && globalThis.process.env) || {},
    (context && context.env) || {});
  return {
    DB: await db(),
    ASSETS: assets,
    // 没配口令时 worker 自己的 authorized() 会锁死后台（ADMIN_OPEN 不设，云上不能裸奔）
    ADMIN_TOKEN: vars.ADMIN_TOKEN || '',
    ADMIN_OPEN: vars.ADMIN_OPEN || '',
    // 和风天气凭证必须显式透传：这里只挑白名单字段，漏一项就等于没配，
    // 而且症状只是"天气悄悄退回免费源"，在后台很难看出是环境变量没接上。
    QWEATHER_HOST: vars.QWEATHER_HOST || '',
    QWEATHER_KID: vars.QWEATHER_KID || '',
    QWEATHER_UID: vars.QWEATHER_UID || '',
    QWEATHER_SUB: vars.QWEATHER_SUB || '',
    QWEATHER_KEY: vars.QWEATHER_KEY || '',
    QWEATHER_KEY_B64: vars.QWEATHER_KEY_B64 || '',
    QWEATHER_KEY_DER: vars.QWEATHER_KEY_DER || '',
    EDGEONE: '1',
  };
}
