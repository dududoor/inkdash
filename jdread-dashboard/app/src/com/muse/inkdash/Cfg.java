package com.muse.inkdash;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;

/**
 * 只有一个必填项：screen.json 的地址。
 * 优先级：adb broadcast（调试用）> SharedPreferences > 随包默认值。
 * 设备是 Android 4.4，证书库只认 150 个老根，所以默认走局域网 HTTP。
 */
public final class Cfg {
    private static final String TAG = "inkdash-cfg";

    /**
     * 随包默认值是电脑自己开"移动热点"时 Windows 固定分给热点网卡的地址：
     * 换城市、换运营商、换路由器都不变，新装设备不用先跑 adb 就能找到后台。
     * 局域网 DHCP 地址（10.1.1.x 那种）写进包里必然过期，所以不作默认值。
     */
    private static final String DEFAULT_URL = "http://192.168.137.1:8787/screen.json";

    private static final String K_URL = "url";
    private static final String K_HASH = "contentHash";
    private static final String K_DAY = "dayKey";
    private static final String K_PARTIALS = "partialsSinceFull";
    private static final String K_LOCKFAILS = "lockFails";
    private static final String K_POLLSEC = "pollSec";
    private static final String K_STANDBY = "standbyVer";
    private static final String K_STANDBY_PURGED = "standbyOriginalsPurged";
    private static final String K_SHUTDOWN = "shutdownVer";
    private static final String K_BOOT = "bootVer";
    private static final String K_CLOUD_ON = "cloudOn";
    private static final String K_CLOUD_URL = "cloudUrl";
    private static final String K_CLOUD_DOWN = "cloudDownUntil";

    private final SharedPreferences sp;
    private String overrideUrl;

    public Cfg(Context c) {
        sp = c.getSharedPreferences("inkdash", Context.MODE_PRIVATE);
    }

    public void setUrl(String url) {
        overrideUrl = url;
        sp.edit().putString(K_URL, url).commit();
        Log.i(TAG, "url = " + url);
    }

    public String url() {
        if (overrideUrl != null && overrideUrl.length() > 0) {
            return overrideUrl;
        }
        String s = sp.getString(K_URL, null);
        if (s == null || s.length() == 0) {
            s = DEFAULT_URL;
        }
        return s;
    }

    /**
     * 本机后台的探测顺序：上次同步成功的地址 → 随包的热点地址。
     * 这里排出来的只是先后，不代表能用：url() 只要 prefs 有值就永远返回它，
     * 换到别的网段后那条会一直指向死地址，所以必须由调用方逐个探、探通再把赢家写回 url()，
     * 图片用的 baseUrl() 才会跟着走。
     */
    public String[] localCandidates() {
        String primary = url();
        if (DEFAULT_URL.equals(primary)) {
            return new String[] { primary };
        }
        return new String[] { primary, DEFAULT_URL };
    }

    /** 主机:端口，用来把 worker 的相对图片路径拼成绝对地址。 */
    public String baseUrl() {
        String u = url();
        int i = u.indexOf("://");
        if (i < 0) {
            return "";
        }
        int p = u.indexOf('/', i + 3);
        return p < 0 ? u : u.substring(0, p);
    }

    public String contentHash() {
        return sp.getString(K_HASH, "");
    }

    public void contentHash(String h) {
        sp.edit().putString(K_HASH, h).commit();
    }

    public String dayKey() {
        return sp.getString(K_DAY, "");
    }

    public void dayKey(String d) {
        sp.edit().putString(K_DAY, d).commit();
    }

    public int partials() {
        return sp.getInt(K_PARTIALS, 0);
    }

    public void partials(int n) {
        sp.edit().putInt(K_PARTIALS, n).commit();
    }

    public int lockFails() {
        return sp.getInt(K_LOCKFAILS, 0);
    }

    public void lockFails(int n) {
        sp.edit().putInt(K_LOCKFAILS, n).commit();
    }

    /** 定时闹钟要按后台下发的拉取间隔续排，而闹钟回调里没有 screen.json，只能靠上次同步时落盘的值。 */
    public int pollSec() {
        return Math.max(30, Math.min(3600, sp.getInt(K_POLLSEC, 300)));
    }

    public void pollSec(int s) {
        sp.edit().putInt(K_POLLSEC, Math.max(30, Math.min(3600, s))).commit();
    }

    /** 推送图清单的版本号；有图没下全时这里存空串，下一轮同步会再试。 */
    public String standbyVer() {
        return sp.getString(K_STANDBY, "");
    }

    public void standbyVer(String v) {
        sp.edit().putString(K_STANDBY, v == null ? "" : v).commit();
    }

    /** 关机画面的版本号；空串=应当回到厂商默认（覆盖槽文件删掉）。 */
    public String shutdownVer() {
        return sp.getString(K_SHUTDOWN, "");
    }

    public void shutdownVer(String v) {
        sp.edit().putString(K_SHUTDOWN, v == null ? "" : v).commit();
    }

    /** 主池已被用户彻底清除：没有 done 标记时，直接清槽而不是重新收编盘上的图。 */
    public boolean standbyOriginalsPurged() {
        return sp.getBoolean(K_STANDBY_PURGED, false);
    }

    public void standbyOriginalsPurged(boolean v) {
        sp.edit().putBoolean(K_STANDBY_PURGED, v).commit();
    }

    /** 已写进裸区的开机图版本；空串=裸区是出厂图（或从未动过）。 */
    public String bootVer() {
        return sp.getString(K_BOOT, "");
    }

    public void bootVer(String v) {
        sp.edit().putString(K_BOOT, v == null ? "" : v).commit();
    }

    /** 云端内容开关：只从本机 screen.json 下发，设备自己不改。 */
    public boolean cloudOn() {
        return sp.getBoolean(K_CLOUD_ON, false);
    }

    public void cloudOn(boolean on) {
        sp.edit().putBoolean(K_CLOUD_ON, on).commit();
    }

    public String cloudUrl() {
        return sp.getString(K_CLOUD_URL, "");
    }

    public void cloudUrl(String u) {
        sp.edit().putString(K_CLOUD_URL, u == null ? "" : u.trim()).commit();
    }

    /** 云端连续失败后的冷却截止（毫秒时间戳）；0 = 下一轮就可以再试。 */
    public long cloudDownUntil() {
        return sp.getLong(K_CLOUD_DOWN, 0L);
    }

    public void cloudDownUntil(long ms) {
        sp.edit().putLong(K_CLOUD_DOWN, ms).commit();
    }

    public static int parseInt(String s, int def) {
        try {
            return Integer.parseInt(s.trim());
        } catch (Exception e) {
            return def;
        }
    }

    /** 读不到就返回 null，绝不因为一个可选文件崩掉。 */
    public static String readIf(File f) {
        if (f == null || !f.isFile()) {
            return null;
        }
        InputStream in = null;
        try {
            in = new FileInputStream(f);
            // 必须整包攒完再解码：每 1024 字节 new String(...,"UTF-8") 会把跨界的多字节汉字劈成乱码
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream((int) f.length());
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
            }
            String s = new String(bos.toByteArray(), "UTF-8").trim();
            return s.length() == 0 ? null : s;
        } catch (Exception e) {
            return null;
        } finally {
            close(in);
        }
    }

    static void close(java.io.Closeable c) {
        if (c != null) {
            try {
                c.close();
            } catch (Exception ignored) {
            }
        }
    }
}
