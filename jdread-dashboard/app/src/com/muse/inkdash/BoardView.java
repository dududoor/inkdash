package com.muse.inkdash;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.view.View;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * 一屏位图常驻，脏了的那条带才重画：
 * 1) 与上一份快照逐 band 比 hash（服务端已保证 hash 只反映真变化，rect 也在里面）
 * 2) 变化的 band 重画进 backing，把它的 rect 交给 vendor 局刷
 * 3) header/status 里有时钟，按分钟单独重画，其余带不动
 */
public class BoardView extends View {

    private final Painter painter = new Painter();
    private final Map<String, String> hashes = new HashMap<String, String>();
    private final Rect dirty = new Rect();
    private Bitmap backing;
    private Canvas bc;
    private JSONObject screen;
    private long lastMinute = -1;
    private int lastFlapSlot;
    private int lastBattery = -2;
    private boolean lastCharging;
    private int lastTemp = -2;
    private boolean wantWhole;
    private String layoutSig;
    private boolean noticeDrawn;
    private long lastWholeMs;
    private LocalState local;
    private TapListener tapListener;

    public BoardView(Context c) {
        super(c);
        backing = Bitmap.createBitmap(Painter.W, Painter.H, Bitmap.Config.RGB_565);
        bc = new Canvas(backing);
        bc.drawColor(Color.WHITE);
    }

    public JSONObject screen() {
        return screen;
    }

    public void forget() {
        hashes.clear();
        screen = null;
    }

    /** 收到新的 screen.json：返回真正变化的 band 数，0 表示这次可以完全不动屏。 */
    public int apply(JSONObject s, long nowMs) {
        boolean first = screen == null;
        screen = s;
        lastMinute = minuteOf(nowMs);
        String sig = layoutSig(s);
        // 版面一变（带被删/新增/挪位），带与带之间那 2px 缝就换地方了：缝不归任何一条带，
        // 谁都不会去刷它，上一版画在那儿的内容会整片留着 —— 看着就是分割线底下的残影。
        // 所以先整幅抹白再全部重画，缝和旧位置一起归零。
        boolean relayout = first || noticeDrawn || !sig.equals(layoutSig);
        layoutSig = sig;
        noticeDrawn = false;
        int changed = 0;
        Rect union = new Rect();
        JSONArray bands = s.optJSONArray("bands");
        if (bands != null) {
            if (relayout) {
                bc.drawColor(Color.WHITE);
                hashes.clear();
            }
            for (int i = 0; i < bands.length(); i++) {
                JSONObject b = bands.optJSONObject(i);
                if (b == null) {
                    continue;
                }
                String id = b.optString("id");
                String h = b.optString("hash", "");
                String old = hashes.get(id);
                hashes.put(id, h);
                if (old != null && old.equals(h)) {
                    continue;
                }
                paintBand(b, s, nowMs);
                union.union(Painter.rectOf(b));
                if (old != null && !first) {
                    changed++;
                }
            }
        }
        if (relayout) {
            wantWhole = true;
            lastWholeMs = android.os.SystemClock.uptimeMillis();
            schedule(new Rect());
        } else if (union.width() > 0) {
            schedule(union);
        }
        lastFlapSlot = slotOf(bandOfType("flapboard"));
        return changed;
    }

    /** 版面指纹：带的集合、顺序、rect 全算进去。hash 含 rect，但带增删会换掉相邻缝的位置。 */
    private static String layoutSig(JSONObject s) {
        JSONArray bands = s.optJSONArray("bands");
        if (bands == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < bands.length(); i++) {
            JSONObject b = bands.optJSONObject(i);
            if (b == null) {
                continue;
            }
            Rect r = Painter.rectOf(b);
            sb.append(b.optString("id")).append(':')
                    .append(r.left).append(',').append(r.top).append(',')
                    .append(r.right).append(',').append(r.bottom).append('|');
        }
        return sb.toString();
    }

    /** 时钟分钟跳变：重画 header 与 status；翻页槽位变了还要重画额度带（服务端 hash 不含时间）。 */
    public void tickClock(long nowMs) {
        if (screen == null || minuteOf(nowMs) == lastMinute) {
            return;
        }
        lastMinute = minuteOf(nowMs);
        Rect u = new Rect();
        JSONArray bands = screen.optJSONArray("bands");
        if (bands != null) {
            for (int i = 0; i < bands.length(); i++) {
                JSONObject b = bands.optJSONObject(i);
                String t = b == null ? "" : b.optString("type");
                boolean clock = "header".equals(t) || "status".equals(t);
                boolean flap = "flapboard".equals(t) && slotOf(b) != lastFlapSlot;
                if (clock || flap) {
                    paintBand(b, screen, nowMs);
                    u.union(Painter.rectOf(b));
                }
            }
        }
        lastFlapSlot = slotOf(bandOfType("flapboard"));
        if (u.width() > 0) {
            schedule(u);
        }
    }

    private int slotOf(JSONObject band) {
        return band == null ? 0 : Painter.flapSlot(band);
    }

    /**
     * 电量只有本机 BatteryManager 读得到。变了就只重画 header 右侧那一小块，
     * 脏区不扩散到整条时间带 —— 局刷面积越小，残影和耗电都越少。
     */
    public void setBattery(int percent, boolean plugged, int tempC) {
        if (percent == lastBattery && plugged == lastCharging && tempC == lastTemp) {
            return;
        }
        lastBattery = percent;
        lastCharging = plugged;
        lastTemp = tempC;
        painter.setBattery(percent, plugged, tempC);
        JSONObject h = bandOfType("header");
        if (h == null || screen == null) {
            return;
        }
        Rect sub = Painter.batteryRect(Painter.rectOf(h));
        bc.save();
        bc.clipRect(sub);
        painter.draw(bc, h, screen, System.currentTimeMillis());
        bc.restore();
        schedule(sub);
    }

    private JSONObject bandOfType(String type) {
        JSONArray bands = screen == null ? null : screen.optJSONArray("bands");
        if (bands == null) {
            return null;
        }
        for (int i = 0; i < bands.length(); i++) {
            JSONObject b = bands.optJSONObject(i);
            if (b != null && type.equals(b.optString("type"))) {
                return b;
            }
        }
        return null;
    }

    /** 整屏重绘 + 清残影（换日、fullAt 定时、手动）。 */
    public void repaintAll(long nowMs) {
        if (screen == null) {
            return;
        }
        // 版面刚变过的那一次 apply 已经整幅抹白重画并排了整屏刷，这里再来一遍只是白闪一次
        if (android.os.SystemClock.uptimeMillis() - lastWholeMs < 3000L) {
            return;
        }
        lastMinute = minuteOf(nowMs);
        // 从白纸重来：只逐带重画的话，带与带之间的缝、以及旧版留下的位置都刷不到，
        // 这条入口既然叫"清残影"，就得把幅面先抹干净。
        bc.drawColor(Color.WHITE);
        noticeDrawn = false;
        JSONArray bands = screen.optJSONArray("bands");
        if (bands != null) {
            for (int i = 0; i < bands.length(); i++) {
                JSONObject b = bands.optJSONObject(i);
                paintBand(b, screen, nowMs);
                hashes.put(b.optString("id"), b.optString("hash", ""));
            }
        }
        wantWhole = true;
        lastWholeMs = android.os.SystemClock.uptimeMillis();
        lastFlapSlot = slotOf(bandOfType("flapboard"));
        schedule(new Rect());
    }

    public void showStatusLine(String msg, long nowMs) {
        bc.drawColor(Color.WHITE);
        painter.drawNotice(bc, msg, nowMs, screen);
        // 提示是覆盖整屏画的，字尾会落进那些不归任何带管的缝里；下一次同步必须整幅抹白重画
        noticeDrawn = true;
        wantWhole = true;
        schedule(new Rect());
    }

    private void paintBand(JSONObject band, JSONObject s, long nowMs) {
        Rect r = Painter.rectOf(band);
        bc.save();
        bc.clipRect(r);
        painter.draw(bc, band, s, nowMs);
        bc.restore();
    }

    private void schedule(Rect changedRect) {
        if (wantWhole) {
            dirty.set(0, 0, Painter.W, Painter.H);
        } else if (dirty.isEmpty()) {
            dirty.set(changedRect);
        } else {
            // 两次 schedule 在 Runnable 跑之前叠加时，set 会把第一个矩形顶掉——
            // backing 虽然已经画好，但那块再也不会被推给屏，直到下次整刷都是残影
            dirty.union(changedRect);
        }
        invalidate(dirty);
        post(new Runnable() {
            public void run() {
                Rect t = new Rect(dirty);
                dirty.setEmpty();
                if (t.width() <= 0) {
                    return;
                }
                if (wantWhole) {
                    wantWhole = false;
                    Eink.whole(BoardView.this, Eink.MODE_FULL);
                } else {
                    Eink.region(BoardView.this, t, Eink.MODE_PARTIAL);
                }
            }
        });
    }

    @Override
    protected void onDraw(Canvas c) {
        // 实测 view 与 backing 都是 1072x1448，1:1 直接贴，不需要缩放
        if (backing != null) {
            c.drawBitmap(backing, 0, 0, null);
        }
    }

    /**
     * 触屏热区，从上到下：
     * 额度带标题栏 = 手动翻一批；诗句区 = 换下一句候选；
     * 中带打卡行 = 打今天的卡；棋格 = 落子（终局则重开）；新闻行 = 打开原文；
     * 最底状态条 = 强制整屏刷。
     * 前四类只改设备本地状态并重画那一条带，走局刷；不碰服务端 hash。
     */
    @Override
    public boolean onTouchEvent(android.view.MotionEvent e) {
        if (e.getAction() != android.view.MotionEvent.ACTION_UP) {
            return true;
        }
        float scale = (float) getHeight() / Painter.H;
        if (scale <= 0 || screen == null) {
            return true;
        }
        int x = (int) (e.getX() / scale);
        int y = (int) (e.getY() / scale);
        handleTap(x, y);
        return true;
    }

    private void handleTap(int x, int y) {
        JSONArray bands = screen.optJSONArray("bands");
        if (bands == null) {
            return;
        }
        for (int i = 0; i < bands.length(); i++) {
            JSONObject b = bands.optJSONObject(i);
            if (b == null) {
                continue;
            }
            Rect r = Painter.rectOf(b);
            if (!r.contains(x, y)) {
                continue;
            }
            String t = b.optString("type");
            if ("mid".equals(t)) {
                if (local != null) {
                    tapMid(b, r, x, y);
                }
            } else if ("poem".equals(t)) {
                if (local != null) {
                    tapPoem(b);
                }
            } else if ("flapboard".equals(t)) {
                if (local != null) {
                    tapFlap(b, r, y);
                }
            } else if ("newslist".equals(t)) {
                tapNews(b, r, x, y);
            } else if ("status".equals(t)) {
                // 热区跟着服务端下发的 status 带矩形走，不再硬编码 y>=H-30：
                // 带高一调，"画的"和"点的"就不会脱节
                if (tapListener != null) {
                    tapListener.onStatusTap();
                }
            }
            return;
        }
    }

    private void tapMid(JSONObject band, Rect r, int x, int y) {
        Rect[] cols = Painter.midCols(r);
        Rect grid = Painter.tttGrid(cols[2]);
        if (grid.contains(x, y)) {
            for (int i = 0; i < 9; i++) {
                if (!Painter.tttCell(grid, i).contains(x, y)) {
                    continue;
                }
                // 终局之后点哪一格都先重开，避免"点了没反应"被当成屏坏了
                if (local.restartIfOver()) {
                    refreshBand(band);
                    return;
                }
                local.humanMove(i, Seed.fnv1a("ttt-" + screen.optString("dayKey")));
                refreshBand(band);
                return;
            }
            return;
        }
        JSONArray hs = band.optJSONArray("habits");
        int n = hs == null ? 0 : hs.length();
        for (int i = 0; i < n && i < 4; i++) {
            if (Painter.habitRow(r, i).contains(x, y)) {
                JSONObject h = hs.optJSONObject(i);
                local.toggleToday(h == null ? "" : h.optString("id", ""));
                refreshBand(band);
                return;
            }
        }
    }

    private void tapPoem(JSONObject band) {
        JSONArray ps = band.optJSONArray("poems");
        int n = ps == null ? 0 : ps.length();
        if (n > 1) {
            local.nextPoem(n);
            refreshBand(band);
        }
    }

    private void tapFlap(JSONObject band, Rect r, int y) {
        if (y < r.top + Painter.HEAD_H) {
            local.advanceFlap(Painter.flapSlot(band));
            refreshBand(band);
        }
    }

    private void tapNews(JSONObject band, Rect r, int x, int y) {
        JSONArray items = band.optJSONArray("items");
        int n = items == null ? 0 : items.length();
        for (int i = 0; i < n; i++) {
            if (!Painter.newsCell(band, r, i).contains(x, y)) {
                continue;
            }
            JSONObject it = items.optJSONObject(i);
            String url = it == null ? "" : it.optString("url", "");
            if (url.length() > 0 && tapListener != null) {
                tapListener.onOpenUrl(url);
            }
            return;
        }
    }

    /** 点击引起的重画只碰那一条带，且一定走局刷 —— 点一下不该把整屏 GC 一遍。 */
    private void refreshBand(JSONObject band) {
        Rect r = Painter.rectOf(band);
        paintBand(band, screen, System.currentTimeMillis());
        invalidate(r);
        final Rect target = new Rect(r);
        post(new Runnable() {
            public void run() {
                Eink.region(BoardView.this, target, Eink.MODE_PARTIAL);
            }
        });
    }

    public interface TapListener {
        void onStatusTap();

        void onOpenUrl(String url);
    }

    /** 打卡、棋局这些只有设备知道的状态；不给就走纯展示，点击只剩整屏刷。 */
    public void setLocal(LocalState l) {
        local = l;
        painter.setLocal(l);
    }

    public void setTapListener(TapListener l) {
        tapListener = l;
    }

    private static long minuteOf(long ms) {
        return ms / 60000L;
    }
}
