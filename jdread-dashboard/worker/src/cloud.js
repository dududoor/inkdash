// 云端 /screen.json 接入：地址清洗 + 从服务器位置探一次通畅度。
// 只接受 http(s)；探针形状校验与设备端同口径（bands 数组 + contentHash 非空），
// 光看 200 不够——CDN 的维护页、登录页都可能是 200 HTML。

const PROBE_MS = 8000;
const MAX_BYTES = 3 * 1024 * 1024;

export function cleanCloudUrl(raw) {
  const s = String(raw == null ? '' : raw).trim().slice(0, 500);
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return '';
  return s.replace(/\/+$/, '');
}

function shapeError(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return '不是 JSON 对象';
  if (!Array.isArray(s.bands) || !s.bands.length) return '缺 bands 数组';
  if (typeof s.contentHash !== 'string' || !s.contentHash) return '缺 contentHash';
  return '';
}

export async function probeCloud(rawUrl, localHash) {
  const url = cleanCloudUrl(rawUrl);
  if (!url) return { ok: false, error: '地址必须是 http:// 或 https:// 开头的完整 URL', ms: 0 };
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_MS);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'jdread-cloud-probe/1' },
      redirect: 'follow',
      signal: ctl.signal
    });
    const text = await r.text();
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, status: r.status, ms: ms, bytes: text.length, error: 'HTTP ' + r.status };
    if (text.length > MAX_BYTES) return { ok: false, status: r.status, ms: ms, bytes: text.length, error: '响应超过 3MB，不像 screen.json' };
    let s;
    try { s = JSON.parse(text); } catch (e) {
      return {
        ok: false, status: r.status, ms: ms, bytes: text.length,
        contentType: r.headers.get('content-type') || '',
        error: '返回的不是 JSON，开头：' + text.slice(0, 80)
      };
    }
    const bad = shapeError(s);
    if (bad) {
      return {
        ok: false, status: r.status, ms: ms, bytes: text.length,
        contentType: r.headers.get('content-type') || '',
        error: 'JSON 结构不对：' + bad
      };
    }
    return {
      ok: true, status: r.status, ms: ms, bytes: text.length,
      contentType: r.headers.get('content-type') || '',
      hash: s.contentHash,
      sameAsLocal: !!localHash && s.contentHash === localHash,
      localHash: localHash || '',
      generatedAt: s.generatedAt || 0,
      dayKey: s.dayKey || '',
      bands: s.bands.length,
      readonly: s.readonly === true,
      url: url
    };
  } catch (e) {
    return {
      ok: false, ms: Date.now() - t0,
      error: e && e.name === 'AbortError' ? '8 秒内没有响应' : String((e && e.message) || e)
    };
  } finally {
    clearTimeout(timer);
  }
}
