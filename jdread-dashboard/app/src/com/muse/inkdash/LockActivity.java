package com.muse.inkdash;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.Handler;
import android.os.PowerManager;
import android.util.Log;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;

import org.json.JSONObject;

import java.io.File;

/**
 * 单向历页：大屏页无操作超时进入，整屏显示当日单向历，触摸任意处返回大屏。
 * 电源键不归本页管：灭屏后厂商 SurfaceFlinger 会画后台推送的 standby 槽图；
 * 这里的 sleepSoon 只是画完后关背光省电，不参与熄屏轮播。
 * 图缺失时显示彩蛋，不放占位空图。
 *
 * 取图四重校验：HTTP 200 + Content-Type 是 image + 体积合理 + 真能解码，
 * 缺任何一条都算失败（那个站对异常日期返回 478 而不是 404）。
 * 出图走 Dither 管线：缩放到屏幅 -> 亮度 -> 误差扩散成 16 灰阶 -> 逐像素 1:1 上屏，
 * 中间不再有任何插值，否则抖动点会被重新抹成连续灰，面板拿到的是脏值。
 */
public class LockActivity extends Activity {
    private static final String TAG = "inkdash-lock";
    private static final int MIN_BYTES = 8 * 1024;
    private static final int MAX_BYTES = 6 * 1024 * 1024;

    private final Handler ui = new Handler();
    private ImageViewHolder holder;
    private Cfg cfg;
    private Store store;

    /** 同 MainActivity.sResumed：单向历挂着时也算"应用在前台"，别让定时闹钟顶回大屏。 */
    static volatile boolean sResumed;

    /**
     * 亮屏后补整屏重绘：厂商在亮/灭屏时把 standby 槽图直写显存，绕开了脏区跟踪，
     * 系统回头只把变化过的那一条推给屏，页面底部就整段留着上一张壁纸（实测分界齐在 col=1240）。
     * 单次补刷不够：厂商亮屏后还会继续改写显存好几秒，见 screenOnReceiver 为什么要打两枪。
     */
    private final Runnable wakeRepaint = new Runnable() {
        public void run() {
            if (holder == null) {
                return;
            }
            holder.invalidate();
            Eink.whole(holder, Eink.MODE_FULL);
            Log.i(TAG, "亮屏补整屏重绘");
        }
    };

    private final BroadcastReceiver screenOnReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            // 厂商 mem 深睡会连第三方闹钟一起清掉（实测 17:59 进 mem 后 18:02 那轮凭空消失），
            // 而本页没有大屏页的 clockTick 兜底：亮屏这一下不续排，链条就永久断在这儿。
            TickReceiver.armTick(c);
            // 两枪：厂商亮屏后好几秒内还在反复改写显存（实测 pan 连翻、内容 ~10s 才稳），
            // 只补一次容易正好撞进它的写入窗口，反而被撕成半屏壁纸半屏页面
            ui.removeCallbacks(wakeRepaint);
            ui.postDelayed(wakeRepaint, 600L);
            ui.postDelayed(wakeRepaint, 4000L);
        }
    };

    @Override
    protected void onResume() {
        super.onResume();
        sResumed = true;
        TickReceiver.armTick(this);
    }

    @Override
    protected void onPause() {
        super.onPause();
        sResumed = false;
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        ui.removeCallbacks(wakeRepaint);
        ui.removeCallbacks(sleepGo);
        try {
            unregisterReceiver(screenOnReceiver);
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        cfg = new Cfg(this);
        store = new Store(this);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN
                | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
        holder = new ImageViewHolder(this);
        setContentView(holder);
        try {
            registerReceiver(screenOnReceiver, new IntentFilter(Intent.ACTION_SCREEN_ON));
        } catch (Exception ignored) {
        }
        loadCard();
    }

    private JSONObject snapshot() {
        String json = store.readText(store.screenFile());
        if (json == null) {
            return null;
        }
        try {
            return new JSONObject(json);
        } catch (Exception ignored) {
            return null;
        }
    }

    /** 进页这一下屏幕可能正灭着，先顶亮：刷新必须在亮屏时做，面板才吃得进图。 */
    private void wake() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "inkdash:flip").acquire(2500L);
        } catch (Exception e) {
            Log.w(TAG, "点亮失败: " + e);
        }
    }

    /** 刷完让波形落定一会儿再熄屏：墨水屏掉电保图，熄屏（关背光）才是真省电。 */
    private void sleepSoon() {
        ui.removeCallbacks(sleepGo);
        ui.postDelayed(sleepGo, 1800L);
    }

    private final Runnable sleepGo = new Runnable() {
        public void run() {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            Log.i(TAG, "单向历已上屏，关背光 vendor=" + Eink.gotoSleep(LockActivity.this));
        }
    };

    private void loadCard() {
        wake(); // 进页这一下系统多半同时把屏按灭了，刷新必须在亮屏时做，面板才吃得进图
        JSONObject s = snapshot();
        final String url = cardUrl(cfg, s);
        final int eggAfter = lockInt(s, "eggAfterFails", 3, 1);
        final int eggSlot = lockInt(s, "eggSlot", 0, 0);
        final int dither = Dither.mode(lockStr(s, "dither"), Dither.FS);
        final long key = dayOf(s);
        final String ver = calStr(s, "ver");
        holder.waitForImage();
        new Thread(new Runnable() {
            public void run() {
                final Bitmap show = obtain(url, key, dither, ver);
                ui.post(new Runnable() {
                    public void run() {
                        if (show != null) {
                            cfg.lockFails(0);
                            holder.set(show);
                        } else {
                            int f = cfg.lockFails() + 1;
                            cfg.lockFails(f);
                            holder.setEgg(f >= eggAfter, eggSlot);
                        }
                        Eink.whole(holder, Eink.MODE_FULL);
                        sleepSoon();
                    }
                });
            }
        }, "lock-img").start();
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
        // 整页可点返回：ImageViewHolder 不是 clickable，事件不会被子 View 吃掉
        if (e.getAction() == MotionEvent.ACTION_UP) {
            finish();
        }
        return true;
    }

    @Override
    public void onBackPressed() {
        finish();
        super.onBackPressed();
    }

    private static JSONObject lockOf(JSONObject s) {
        return s == null ? null : s.optJSONObject("lock");
    }

    private static int lockInt(JSONObject s, String k, int def, int min) {
        JSONObject l = lockOf(s);
        return Math.max(min, l == null ? def : l.optInt(k, def));
    }

    /** 后台没下发这个字段时给空串，由 Dither.mode() 落回调用方默认的档。 */
    private static String lockStr(JSONObject s, String k) {
        JSONObject l = lockOf(s);
        return l == null ? "" : l.optString(k, "");
    }

    /** 单向历页用的抖动档；预取时和进页时必须同一个档，否则缓存对不上。 */
    static int ditherOf(JSONObject s) {
        return Dither.mode(lockStr(s, "dither"), Dither.FS);
    }

    /** lock.cal.&lt;k&gt;：今天这张单向历的内容版本走这里，后台覆盖后设备才会重下。 */
    static String calStr(JSONObject s, String k) {
        JSONObject l = lockOf(s);
        JSONObject c = l == null ? null : l.optJSONObject("cal");
        return c == null ? "" : c.optString(k, "");
    }

    /** lock.cal.vers 里某一天对应的内容版本；没下发就返回空串，沿用旧文件名。 */
    static String calVerFor(JSONObject s, String dayKey) {
        JSONObject l = lockOf(s);
        JSONObject c = l == null ? null : l.optJSONObject("cal");
        JSONObject v = c == null ? null : c.optJSONObject("vers");
        return v == null ? "" : v.optString(dayKey, "");
    }

    /** 大屏页预取时也按同一套规则算今天该缓存哪张。 */
    static String cardUrl(Cfg cfg, JSONObject s) {
        JSONObject l = lockOf(s);
        String u = l == null ? "" : l.optString("url", "");
        if (u.length() == 0 || u.startsWith("http://") || u.startsWith("https://")) {
            return u;
        }
        // worker 默认给的是 /card.jpg 代理路径：设备只保证够得着 worker，未必出得了公网
        return cfg.baseUrl() + (u.startsWith("/") ? u : "/" + u);
    }

    static long dayOf(JSONObject s) {
        long dk = s == null ? 0 : parseDay(s.optString("dayKey", "0"));
        return dk > 0 ? dk : todayKey();
    }

    /**
     * 取当天单向历落盘，缓存里已经是这个版本就算成功。四重校验：状态码、Content-Type、体积、能解码。
     * 给大屏页换日时预取用，空闲切页才不会先闪一张"还没取到"。
     * ver 是 worker 给的内容版本：为空沿用老文件名（与升级前一致），变了就必须重下。
     */
    static boolean cacheCard(Store store, String url, long key, String ver) {
        File f = store.calFile(key, ver);
        if (f.isFile() && f.length() >= MIN_BYTES) {
            return true;
        }
        if (url == null || url.length() == 0) {
            return false;
        }
        Api.Res r = Api.get(url);
        if (r.status != 200 || r.body == null || r.body.length < MIN_BYTES || r.body.length > MAX_BYTES
                || !r.contentType.toLowerCase().startsWith("image")) {
            Log.w(TAG, "单向历不合格 status=" + r.status + " type=" + r.contentType
                    + " bytes=" + (r.body == null ? 0 : r.body.length) + " err=" + r.error);
            return false;
        }
        store.write(f, r.body);
        store.dropOtherCalendarVersions(key, ver);
        store.pruneCalendar();
        return true;
    }

    /** 老快照没有版本字段时的调用形状：等价于 ver 为空。 */
    static boolean cacheCard(Store store, String url, long key) {
        return cacheCard(store, url, key, "");
    }

    private static long parseDay(String s) {
        try {
            return Long.parseLong(s);
        } catch (Exception e) {
            return 0;
        }
    }

    private static long todayKey() {
        java.util.Calendar c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("GMT+08:00"));
        return c.get(java.util.Calendar.YEAR) * 10000L
                + (c.get(java.util.Calendar.MONTH) + 1) * 100L
                + c.get(java.util.Calendar.DAY_OF_MONTH);
    }

    private Bitmap obtain(String url, long key, int dither, String ver) {
        cacheCard(store, url, key, ver);
        // 抖动成品命中就直接用：解码一张 PNG 两百毫秒，现场算要一到三秒，
        // 那段时间屏上只能留白。文件名里带版本和抖动档，图或档位一变自然失效。
        File gray = store.calGrayFile(key, ver, dither);
        Bitmap hit = decodeGray(gray);
        if (hit != null) {
            Log.i(TAG, "单向历出图命中抖动缓存 " + hit.getWidth() + "x" + hit.getHeight() + " mode=" + dither);
            return hit;
        }
        Bitmap src = decodeFit(store.calFile(key, ver));
        if (src == null) {
            return null;
        }
        long t0 = android.os.SystemClock.uptimeMillis();
        try {
            Bitmap out = ditherToGray(src, Painter.W, Painter.H, dither);
            Log.i(TAG, "单向历出图 " + out.getWidth() + "x" + out.getHeight()
                    + " mode=" + dither + " 耗时=" + (android.os.SystemClock.uptimeMillis() - t0) + "ms");
            saveGray(store, gray, out);
            return out;
        } catch (Throwable t) {
            // 老机器上大图可能 OOM，抖动这步失败就退回原图：宁可灰阶不准，也不能整页判缺失
            Log.w(TAG, "抖动管线失败，退回原图: " + t);
            return src;
        }
    }

    private static final int MIN_GRAY_BYTES = 4096;

    /**
     * 同步线程顺手把当天成品图算好：空闲切进单向历页时直接命中，连首开那 1 秒多的留白也省掉。
     * 同一天同一版本只算一次——成品在盘上就返回。
     */
    static void warmGray(Store store, long key, String ver, int dither) {
        File gray = store.calGrayFile(key, ver, dither);
        if (gray.isFile() && gray.length() >= MIN_GRAY_BYTES) {
            return;
        }
        Bitmap src = decodeFit(store.calFile(key, ver));
        if (src == null) {
            return;
        }
        try {
            saveGray(store, gray, ditherToGray(src, Painter.W, Painter.H, dither));
            Log.i(TAG, "预抖动就绪 " + gray.getName());
        } catch (Throwable t) {
            Log.w(TAG, "预抖动失败: " + t);
        }
    }

    /** 抖动图是逐像素 1:1 的成品，尺寸超过屏幅就说明文件坏了，重新算。 */
    private static Bitmap decodeGray(File f) {
        if (f == null || !f.isFile() || f.length() < MIN_GRAY_BYTES) {
            return null;
        }
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inPreferredConfig = Bitmap.Config.RGB_565;
        try {
            Bitmap b = BitmapFactory.decodeFile(f.getAbsolutePath(), o);
            if (b == null) {
                return null;
            }
            if (b.getWidth() > Painter.W || b.getHeight() > Painter.H) {
                b.recycle();
                return null;
            }
            return b;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 写 .tmp 再改名：掉电时宁可作废一张缓存，也不能留半截 PNG 让下次解码失败。 */
    private static void saveGray(Store store, File f, Bitmap b) {
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        try {
            java.io.FileOutputStream o = new java.io.FileOutputStream(tmp);
            try {
                b.compress(Bitmap.CompressFormat.PNG, 100, o);
                o.getFD().sync();
            } finally {
                o.close();
            }
            if (!tmp.renameTo(f)) {
                tmp.delete();
            }
            store.pruneCalendar();
        } catch (Throwable t) {
            Log.w(TAG, "抖动图落盘失败: " + t);
            tmp.delete();
        }
    }

    /**
     * 缩放到屏幅内接框 -> 亮度 -> 误差扩散到 16 灰阶，产出一张与目标框逐像素对应的 RGB_565 图。
     * 尺寸按面板常量算（本页是 FLAG_FULLSCREEN，窗口就是 1072x1448），这样绘制时不需要再插值。
     */
    private static Bitmap ditherToGray(Bitmap src, int vw, int vh, int mode) {
        float s = Math.min((float) vw / src.getWidth(), (float) vh / src.getHeight());
        int dw = Math.max(1, Math.round(src.getWidth() * s));
        int dh = Math.max(1, Math.round(src.getHeight() * s));
        Bitmap scaled = Bitmap.createScaledBitmap(src, dw, dh, true);
        int[] px = new int[dw * dh];
        scaled.getPixels(px, 0, dw, 0, 0, dw, dh);
        if (scaled != src) {
            scaled.recycle();
        }
        Dither.apply(px, dw, dh, mode);
        Bitmap out = Bitmap.createBitmap(dw, dh, Bitmap.Config.RGB_565);
        out.setPixels(px, 0, dw, 0, 0, dw, dh);
        return out;
    }

    /** 先只读边界挑 inSampleSize，避免 1080 级原图一次性铺满 4G 内存。 */
    private static Bitmap decodeFit(File f) {
        if (f == null || !f.isFile() || f.length() < MIN_BYTES) {
            return null;
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(f.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null;
        }
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inPreferredConfig = Bitmap.Config.RGB_565;
        int sample = 1;
        while (bounds.outWidth / sample > Painter.W * 2 || bounds.outHeight / sample > Painter.H * 2) {
            sample *= 2;
        }
        o.inSampleSize = sample;
        try {
            return BitmapFactory.decodeFile(f.getAbsolutePath(), o);
        } catch (Exception e) {
            return null;
        }
    }

    // ---------------------------------------------------------------- 显示
    private static class ImageViewHolder extends View {
        private Bitmap bmp;
        private boolean egg;
        private int eggSlot;
        // 出图前那 1 秒多抖动时间算"等图"，不是失败：这期间只留白。
        // 原来这里会先画一句"今日图片还没取到"，卡片随后盖上来，看着就像抓取报错。
        private boolean pending = true;
        private final Paint p = new Paint(Paint.FILTER_BITMAP_FLAG);
        private final ColorMatrix gray = new ColorMatrix();
        private final Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);

        ImageViewHolder(android.content.Context c) {
            super(c);
            gray.setSaturation(0);
            p.setColorFilter(new ColorMatrixColorFilter(gray));
            text.setColor(Color.rgb(30, 30, 30));
        }

        void set(Bitmap b) {
            bmp = b;
            egg = false;
            pending = false;
            invalidate();
        }

        void setEgg(boolean on, int slot) {
            egg = on;
            eggSlot = slot;
            bmp = null;
            pending = false;
            invalidate();
        }

        void waitForImage() {
            bmp = null;
            egg = false;
            pending = true;
            invalidate();
        }

        @Override
        protected void onMeasure(int wSpec, int hSpec) {
            // 裸 View 走 wrap_content 会只拿到原图大小，这里强制吃满窗口
            setMeasuredDimension(View.MeasureSpec.getSize(wSpec), View.MeasureSpec.getSize(hSpec));
        }

        @Override
        protected void onDraw(Canvas c) {
            c.drawColor(Color.WHITE);
            int w = getWidth();
            int h = getHeight();
            if (bmp != null) {
                int bw = bmp.getWidth();
                int bh = bmp.getHeight();
                if (bw <= w && bh <= h) {
                    // contain：单向历的月份胶囊和页脚都是内容，宁可留一条窄边也不能裁掉。
                    // 抖动图的每个像素就是一格灰阶，只能整数坐标 1:1 摆，任何缩放/滤波都会把抖出来的点重新抹糊。
                    c.drawBitmap(bmp, (w - bw) / 2, (h - bh) / 2, null);
                } else {
                    // 只有抖动那步 OOM 退回原图才走到这里：保命优先，按老办法灰度缩放铺进来
                    float s = Math.min((float) w / bw, (float) h / bh);
                    int dw = Math.round(bw * s);
                    int dh = Math.round(bh * s);
                    c.drawBitmap(bmp, null, new Rect((w - dw) / 2, (h - dh) / 2, (w + dw) / 2, (h + dh) / 2), p);
                }
                return;
            }
            if (pending) {
                return; // 等图期间留白，别写成"没取到"
            }
            if (egg) {
                drawEgg(c, w, h);
            } else {
                String t = "单向历今日图片还没取到";
                text.setTextSize(40);
                c.drawText(t, (w - text.measureText(t)) / 2f, h / 2f, text);
            }
        }

        private void drawEgg(Canvas c, int w, int h) {
            float size = Math.min(w, h) * 0.42f;
            float cx = w / 2f;
            float cy = h / 2f;
            android.graphics.Paint box = new android.graphics.Paint(Paint.ANTI_ALIAS_FLAG);
            box.setStyle(android.graphics.Paint.Style.STROKE);
            box.setStrokeWidth(6);
            box.setColor(Color.rgb(30, 30, 30));
            c.drawRoundRect(new android.graphics.RectF(cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2),
                    24, 24, box);
            int n = eggSlot + 1;
            float r = size * 0.075f;
            float g = size * 0.28f;
            float[][] pts = {{-1, -1}, {1, -1}, {-1, 1}, {1, 1}, {0, 0}, {0, -1}, {0, 1}};
            // 1..6 的骰面点位，7 个点位取对应子集刚好覆盖标准布局
            int[][] seq = {{5}, {0, 6}, {0, 6, 4}, {0, 1, 3, 4}, {0, 1, 3, 4, 5}, {0, 1, 2, 3, 4, 6}};
            int[] use = n >= 1 && n <= 6 ? seq[n - 1] : seq[4];
            for (int i = 0; i < use.length; i++) {
                float[] q = pts[use[i]];
                c.drawCircle(cx + q[0] * g, cy + q[1] * g, r, box);
            }
            box.setStyle(android.graphics.Paint.Style.FILL);
            text.setTextSize(30);
            String s = "今日单向历缺失 · 彩蛋 " + n + "/6";
            c.drawText(s, (w - text.measureText(s)) / 2f, cy + size / 2 + 60, text);
        }
    }
}
