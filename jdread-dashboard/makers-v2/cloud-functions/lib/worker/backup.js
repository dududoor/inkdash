// 备份与迁移导出。
// 完整备份 = 原样 KV 字符串。日志与单向历缓存不进来（日志是排障用的，缓存可以重新抓，
// 塞进来只会让备份每天多几 MB）。熄屏/关机/开机图也不在备份里：那些图只在设备自己盘上。
// 注意：config 里可能有 Provider 的 token/header 明文，导出文件要当敏感文件保管。

export const BACKUP_FORMAT = 'jdread-kv-backup';
const CORE_KEYS = ['config', 'snapshot', 'base', 'device'];

function byteLen(s) {
  return typeof s === 'string' ? s.length : 0;
}

export async function collectBackup(env) {
  const keys = {};
  let bytes = 0;
  for (const k of CORE_KEYS) {
    const v = await env.DB.get(k);
    if (v == null) continue;
    bytes += byteLen(v);
    keys[k] = v;
  }

  return {
    format: BACKUP_FORMAT,
    version: 2,
    app: 'jdread-dashboard',
    exportedAt: new Date().toISOString(),
    note: 'config 内可能有 token/header 明文；不含同步日志、单向历缓存和设备本地的熄屏图。',
    stats: { keys: Object.keys(keys).length, bytes: bytes },
    keys: keys
  };
}

// EdgeOne Pages 只读迁移验证用：把当前快照里的"设备控制指令"全部清空。
// 静态站没有 /card.jpg 代取能力，原样下发 lock.cal 会让设备朝一个静态服务器要未来几天的图。
// 控制面永远只认局域网后端。
export async function collectStaticScreen(env) {
  const raw = await env.DB.get('snapshot');
  if (!raw) throw new Error('还没有快照，先等一次聚合或点“保存并刷新”');
  const s = JSON.parse(raw);
  delete s.cloud; // 云端地址只从本机下发，静态文件不能自己指路
  delete s.device; // 设备局域网地址对公网访问者没有意义
  s.readonly = true;
  if (s.lock && typeof s.lock === 'object') {
    s.lock.cal = { days: [], url: '/card.jpg?d=' };
  }
  return s;
}

export function backupFileName(d) {
  const p = n => String(n).padStart(2, '0');
  return 'jdread-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '.json';
}
