// env.DB 的落地：云端走 Blob，本机联调走文件目录。
// worker/src 一行不改 —— 它只认 env.DB 的 get/put/delete/list 四个方法。

// Blob 的键按目录组织，冒号不安全；我们自己写的键冒号只出现在前缀位上
// （calcache:<day> 是唯一带冒号的键族），所以"第一个冒号 ↔ 斜杠"可逆。
export const toStoreKey = k => String(k).replace(':', '/');
export const fromStoreKey = k => String(k).replace('/', ':');

export function kvFromStore(store) {
  return {
    async get(k) {
      const v = await store.get(toStoreKey(k));
      return v == null ? null : v;
    },
    async put(k, v) { await store.set(toStoreKey(k), String(v)); },
    async delete(k) { await store.delete(toStoreKey(k)); },
    async list(opts) {
      const r = await store.list({ prefix: toStoreKey((opts && opts.prefix) || '') });
      const blobs = (r && r.blobs) || [];
      return { keys: blobs.map(b => ({ name: fromStoreKey(b.key) })) };
    },
  };
}
