// 只在 EDGEONE_BLOB_DIR 存在时被动态 import（本机联调）。
// 顶层不放 node: 导入，云端运行时不用为它做任何事。
import fs from 'node:fs';
import path from 'node:path';

export function fileStore(dir) {
  const file = k => path.join(dir, String(k).replace(/[^a-zA-Z0-9._-]/g, '_') + '.txt');
  fs.mkdirSync(dir, { recursive: true });
  return {
    async get(k) {
      try { return fs.readFileSync(file(k), 'utf8'); } catch (e) { return null; }
    },
    async set(k, v) {
      const f = file(k);
      fs.writeFileSync(f + '.tmp', String(v));
      fs.renameSync(f + '.tmp', f);
    },
    async delete(k) { try { fs.unlinkSync(file(k)); } catch (e) { /* 本来就没有 */ } },
    async list(opts) {
      const prefix = String((opts && opts.prefix) || '').replace(/[^a-zA-Z0-9._-]/g, '_');
      const names = fs.readdirSync(dir).filter(n => n.endsWith('.txt') && n.startsWith(prefix));
      return { blobs: names.map(n => ({ key: n.slice(0, -4) })) };
    },
  };
}
