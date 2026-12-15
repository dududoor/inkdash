// 版面几何。服务端算好每个 band 的绝对 rect，
// 设备端与配置页预览都吃同一份 rect —— 预览所见即屏幕所得，不留白的保证也在这里。
// 这里的不变量：所有 rect 互不重叠，且自下而上刚好把 status 贴住 1448，绝不溢出。

export const CANVAS = { w: 1072, h: 1448, density: 300 };
export const STATUS_H = 30;
export const GAP = 2;

export const NEWS_HEAD = 34;      // 新闻带的区块标题行
export const NEWS_MIN_PITCH = 44; // 低于这个行距就少显示几条，而不是挤到看不清
// 48 = 28px 标题 + 8 行内余量。原来 64 是"字小行疏"的舒适值，
// 结果省下来的高度全堆在额度带的空行里；压到 48 让释放的像素换成条数。
export const NEWS_PREF_PITCH = 48;
export const NEWS_MAX_PITCH = 96; // 超过这个就把富余交给居中留白，不做"字小行疏"的大空行
// 新闻带向诗词带"伸手"的上限：最多 10 条 × 48px。11 条排满时最后一条紧贴分割线，
// 看着像溢出而不是"今日热点"，所以省出的 22px 给诗句换字号（70 → 76）和右栏块距，
// 而不是摊成 45px 的窄行。注意这只是 flex 分配的上限，不是条数硬顶：
// 关掉诗词带或关掉额度看板时新闻仍然可以把整屏填满，那时 10 条反而是一屏大空行。
export const NEWS_MAX_ITEMS = 10;
// 屏上资讯的目标条数（2026-10-31 用户定）：14 条是按"新闻带自己的高度"排出来的，
// 想再多一条就得从别处借。借中带而不是诗词带 —— 诗词那句大字是整屏的视觉落点，
// 压小之后满屏会发闷；中带四列里最占高的是二维码列和棋格，往下压只是棋格小一圈。
export const NEWS_TARGET_ITEMS = 15;
// 中带能压到的底线：再低倒计时那列就只剩 24px 行高，20px 的字和行间点线会碰在一起；
// 二维码列在 232 以上都还是 4px 模块（132px 见方），不受影响。
const MID_MIN_H = 232;
// 额度带一行：24px 名称 / 28px 百分比 / 14px 进度条 / 18px 余量 / 16px 重置。
// 56 是"每项一行、行间空着"的排法，可这本来就该是仪表盘不是列表 —— 压到 42 之后
// 省出的 42px 往下传给诗词带，屏上仍然一眼读得完。
export const FLAP_ROW_H = 42;

// 区块标题行（黑底）右侧那条 17px 灰色小字能用的宽度。设备端 Painter.section:220 的算式是
// r.width() - 22(左右各内缩 11) - 标题宽 - 16(标题与小字的间隙)；
// "今日热点""额度看板"都是 4 个 20px 汉字（advance 正好等于字号）加 3 段 3px 字距 = 89，
// 所以可用宽度 = 1072 - 22 - 89 - 16 = 945。改了那三个数就要同步改这里，否则服务端排满、
// 设备端装不下，会被 ellipsize 从行尾整段啃掉。
export const SECTION_SUB_W = CANVAS.w - 22 - 89 - 16;
// 服务端估宽只分"全角 17 / 半角 9"两档，可屏上半角大写字母实测能到 12px（Roadster 这类专名最吃亏），
// 所以真正拿去排的预算再让出 30px。宁可少一个字，也不能多一个字被啃成省略号。
export const HOT_SUB_W = SECTION_SUB_W - 30;

// type → 固定高度；flex 带（news）拿掉所有剩余
export function bandHeight(band, ctx) {
  switch (band.type) {
    case 'header': return 118;
    // 看板高度只按屏上实际行数算（池子不足可见槽位时不留空行），其余的行靠翻转出场
    case 'flapboard': return 34 + GAP + Math.max(1, Math.min(band.rotate.visible, band.rows.length)) * FLAP_ROW_H;
    case 'newslist': return NEWS_HEAD + GAP + Math.max(1, band.items.length) * NEWS_PREF_PITCH;
    case 'poem': return 240;
    case 'mid': return 252;
    case 'lights': return 96 + (ctx.footExtra || 0);
    default: return 100;
  }
}

// flex 带"够用就行"的高度上限；返回 0 表示不设上限，把剩余空间全吃掉。
// 额度看板（flapboard）在的时候，新闻带封顶 10 条，省出的像素归诗句；
// 看板一关，它让出的那 162px 就该换成资讯条数（自动补候补新闻），不再转给诗词带——
// 后台关掉看板的意图就是"这块地方给今日热点"，转给诗句等于点了个寂寞。
function flexWant(band, active) {
  if (band.type === 'newslist') {
    if (active.some(b => b.type === 'flapboard')) return NEWS_HEAD + GAP + NEWS_MAX_ITEMS * NEWS_PREF_PITCH;
    return 0;
  }
  return 0;
}

// 新闻带按自己的高度排不满目标条数时，把差额从中带借过来。
// 不借的条件都要么借了白借（候补不够，只是把行距拉稀），要么本来就不该借（看板在时新闻按 10 条封顶）。
function lendToNews(h, active) {
  const ni = active.findIndex(b => b.type === 'newslist');
  const mi = active.findIndex(b => b.type === 'mid');
  if (ni < 0 || mi < 0) return;
  const news = active[ni];
  const cands = (news.items || []).length + (news.fillers || []).length;
  if (cands < NEWS_TARGET_ITEMS) return;
  if (active.some(b => b.type === 'flapboard')) return;
  const want = NEWS_HEAD + GAP + NEWS_TARGET_ITEMS * NEWS_PREF_PITCH;
  const give = Math.min(want - h[ni], h[mi] - MID_MIN_H);
  if (give > 0) {
    h[ni] += give;
    h[mi] -= give;
  }
}

// bands: [{id,type,on,flex,...}]（on!==false 才参与）
// 返回带 rect 的数组；flex 带拿到全部剩余空间，并按实际高度回算行距与显示条数。
export function computeLayout(bands, ctx) {
  const active = bands.filter(b => b.on !== false);
  const gaps = active.length * GAP;
  const fixedH = active.filter(b => !b.flex)
    .reduce((s, b) => s + bandHeight(b, ctx), 0);
  let avail = CANVAS.h - STATUS_H - gaps - fixedH;

  const h = active.map(b => (b.flex ? 0 : bandHeight(b, ctx)));

  if (active.some(b => b.flex)) {
    if (avail < 0) {
      // 固定带本身已经撑爆（用户开了太多块）：整体等比压缩，宁可字小也不让底部掉出屏幕
      const scale = Math.max(0.62, (CANVAS.h - STATUS_H - gaps) / Math.max(1, fixedH));
      for (let i = 0; i < active.length; i++) if (!active[i].flex) h[i] = Math.round(h[i] * scale);
      avail = 0;
    }
    const idx = active.map((b, i) => (b.flex ? i : -1)).filter(i => i >= 0);
    const each = Math.floor(avail / idx.length);
    idx.forEach((bi, k) => { h[bi] = each + (k === idx.length - 1 ? avail - each * idx.length : 0); });
    // flex 带用不完的部分交给诗词带（它是这块屏唯一"越高越好"的固定带）：
    // 诗词带本身不是 flex，拿不到剩余空间，不转给它这些像素就只会变成新闻的大空行。
    const gi = active.findIndex(b => b.type === 'poem');
    if (gi >= 0) {
      idx.forEach(bi => {
        const want = flexWant(active[bi], active);
        if (want > 0 && bi !== gi && h[bi] > want) {
          h[gi] += h[bi] - want;
          h[bi] = want;
        }
      });
    }
    lendToNews(h, active);
  }

  const out = [];
  let y = 0;
  active.forEach((b, i) => {
    const band = Object.assign({}, b, { rect: [0, y, CANVAS.w, h[i]] });
    if (band.type === 'flapboard') {
      // 行高从实际带高反推（而不是硬发 56）：固定带撑爆时被整体压缩，行高得跟着缩，否则尾部掉出带外
      const rows = Math.max(1, Math.min(band.rotate.visible, band.rows.length));
      band.rowH = Math.max(34, Math.floor((h[i] - 34 - GAP) / rows));
    }
    if (band.type === 'newslist') {
      const area = Math.max(0, h[i] - NEWS_HEAD - GAP);
      const fillers = band.fillers || [];
      delete band.fillers;
      const cands = band.items.concat(fillers);
      let n = Math.max(1, band.items.length);
      // 行距被拉得太开 → 用候补新闻往里填，宁可多几条也不留白
      while (n < cands.length && area / n > NEWS_PREF_PITCH) n++;
      let pitch = Math.floor(area / n);
      // 行距挤到读不动 → 砍条数
      if (pitch < NEWS_MIN_PITCH) {
        n = Math.max(1, Math.floor(area / NEWS_MIN_PITCH));
        pitch = Math.floor(area / n);
      }
      pitch = Math.min(pitch, NEWS_MAX_PITCH);
      band.dropped = Math.max(0, cands.length - n);
      const cut = cands.slice(0, n);
      // pinned（豆瓣热评那类点缀行）永远排在可见区最末：上面那个 while 会把候补新闻
      // 接到 items 后面填满高度，不挪一下的话点缀行就会夹在新闻中间，像是排序出了错。
      band.items = cut.filter(x => !x.pinned).concat(cut.filter(x => x.pinned));
      band.pitch = pitch;
      // 行距被拉到 78px 以上还填不满，说明条目不够：让设备端把标题排两行吃掉高度
      band.lines = pitch >= 78 ? 2 : 1;
      band.slack = Math.max(0, area - n * pitch); // 剩余由设备端居中消化，不会堆在底部
    }
    out.push(band);
    y += h[i] + GAP;
  });
  out.push({ id: 'status', type: 'status', rect: [0, CANVAS.h - STATUS_H, CANVAS.w, STATUS_H] });
  return out;
}
