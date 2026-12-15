package com.muse.inkdash;

import android.content.Context;
import android.os.Environment;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;

/**
 * 本地缓存：屏幕 JSON + 单向历原图（按 dayKey 存，留 30 天）。
 * 全部落在 filesDir —— 4.4 上读 /sdcard 要权限，自己的私有目录不用。
 */
public final class Store {
    private static final String TAG = "inkdash-store";
    private static final int KEEP_DAYS = 30;

    private final File dir;

    public Store(Context c) {
        dir = c.getFilesDir();
    }

    public File screenFile() {
        return new File(dir, "screen.json");
    }

    public File calDir() {
        File f = new File(dir, "cal");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    /**
     * 某一天单向历的落盘位置。带上 worker 给的内容版本（KV 里的字节指纹）后文件名就是
     * c&lt;day&gt;-&lt;ver&gt;.jpg：源站迟到补图、后台人工覆盖都会让版本变号，设备据此重下，
     * 不会再让"文件在盘就短路"把错日期那张挂一整天（2026-10-29 实测踩过）。
     * 老快照没有版本字段时传空串，退回升级前的 c&lt;day&gt;.jpg，不影响已有缓存。
     */
    public File calFile(long dayKey, String ver) {
        String v = sanitize(ver);
        return new File(calDir(), "c" + dayKey + (v.length() == 0 ? "" : "-" + v) + ".jpg");
    }

    /** 写入某天新版本后清掉同一天的旧版本文件，保证一天只占一格、淘汰计数也准。 */
    public void dropOtherCalendarVersions(long dayKey, String keepVer) {
        // 同一个版本还会带抖动缓存（…g<mode>.png），前缀认到版本号为止，
        // 否则下完新图就把刚算好的抖动图一起删了。
        String keep = "c" + dayKey + sanitizeSuffix(keepVer);
        File[] fs = calDir().listFiles();
        if (fs == null) {
            return;
        }
        for (File f : fs) {
            String n = f.getName();
            if (!n.startsWith("c" + dayKey)) {
                continue;
            }
            boolean sameVer = n.startsWith(keep)
                    && (n.length() == keep.length() || n.charAt(keep.length()) == '.');
            if (!sameVer) {
                f.delete();
            }
        }
    }

    /**
     * 抖动后的成品图（屏幕尺寸、16 级灰、1:1 像素）。进单向历页直接解码这张，
     * 省掉每次 1~3 秒的现场抖动。名字带日期+版本+抖动档，三者任一变化就自动作废。
     */
    public File calGrayFile(long dayKey, String ver, int mode) {
        String v = sanitize(ver);
        return new File(calDir(), "c" + dayKey + (v.length() == 0 ? "" : "-" + v) + ".g" + mode + ".png");
    }

    private static String sanitizeSuffix(String ver) {
        String v = sanitize(ver);
        return v.length() == 0 ? "" : "-" + v;
    }

    private static String sanitize(String s) {
        if (s == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length() && sb.length() < 24; i++) {
            char c = s.charAt(i);
            if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    /** 熄屏槽图的临时落点：先把整套图渲染好，全部成功才动系统目录。 */
    public File standbyDir() {
        File f = new File(dir, "standby");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    /** 首次覆盖系统 standby 槽前，把原图全量拷到这里；后台清空清单时原样搬回去。 */
    public File standbyBackupDir() {
        File f = new File(dir, "standby-backup");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    /** 设备本地图片管理：清单、原图、按抖动档缓存的横版渲染、缩略图。 */
    public File imgDir() {
        File f = new File(dir, "imgmgr");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    public File imgStandbyDir() {
        File f = new File(imgDir(), "standby");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    public File imgRenderedDir() {
        File f = new File(imgDir(), "rendered");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    public File imgThumbDir() {
        File f = new File(imgDir(), "thumbs");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    /** 开机 logo 的工作目录：出厂裸区备份 + 待写 BMP 都放这里（root 的 dd 能直接读写私有目录）。 */
    public File bootDir() {
        File f = new File(dir, "bootlogo");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }

    public void write(File f, byte[] data) {
        // 先写同名 .tmp、fsync 再 rename：直接覆盖时进程中途被杀或掉电，
        // 留下的就是半截 screen.json / 少了 done 标记的主池，下一轮只能整个重来。
        File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
        if (writeTo(tmp, data)) {
            if (rename(tmp, f)) {
                return;
            }
            tmp.delete();
        }
        writeTo(f, data); // 极少数 ROM 的私有目录 rename 不通，宁可退回原地覆盖也别丢数据
    }

    private boolean rename(File from, File to) {
        try {
            return from.renameTo(to);
        } catch (Exception e) {
            return false;
        }
    }

    private boolean writeTo(File f, byte[] data) {
        FileOutputStream out = null;
        try {
            out = new FileOutputStream(f);
            out.write(data);
            out.getFD().sync();
            return true;
        } catch (Exception e) {
            Log.w(TAG, "写失败 " + f.getName() + ": " + e);
            return false;
        } finally {
            Cfg.close(out);
        }
    }

    public void writeText(File f, String s) {
        try {
            write(f, s.getBytes("UTF-8"));
        } catch (Exception ignored) {
        }
    }

    public String readText(File f) {
        return Cfg.readIf(f);
    }

    public byte[] readBytes(File f) {
        if (f == null || !f.isFile()) {
            return null;
        }
        java.io.InputStream in = null;
        try {
            in = new java.io.FileInputStream(f);
            int len = (int) f.length();
            byte[] buf = new byte[len];
            int off = 0;
            while (off < len) {
                int n = in.read(buf, off, len - off);
                if (n <= 0) {
                    break;
                }
                off += n;
            }
            return off == len ? buf : java.util.Arrays.copyOf(buf, off);
        } catch (Exception e) {
            return null;
        } finally {
            Cfg.close(in);
        }
    }

    /**
     * 只按文件名里的 dayKey 淘汰，不递归任何系统目录。
     * 一天现在占两个文件（原图 + 抖动图），按文件数淘汰会变成只留半个月。
     */
    public void pruneCalendar() {
        File[] fs = calDir().listFiles();
        if (fs == null) {
            return;
        }
        java.util.TreeSet<Long> days = new java.util.TreeSet<Long>();
        for (File f : fs) {
            long d = dayOfFile(f.getName());
            if (d > 0) {
                days.add(d);
            }
        }
        if (days.size() <= KEEP_DAYS) {
            return;
        }
        java.util.HashSet<Long> drop = new java.util.HashSet<Long>();
        java.util.Iterator<Long> it = days.iterator();
        for (int i = days.size() - KEEP_DAYS; i > 0 && it.hasNext(); i--) {
            drop.add(it.next());
        }
        for (File f : fs) {
            if (drop.contains(dayOfFile(f.getName()))) {
                f.delete();
            }
        }
    }

    /** c20261031-2544.g1.png → 20261031；认不出就返回 0，调用方整条跳过。 */
    private static long dayOfFile(String n) {
        if (n == null || !n.startsWith("c")) {
            return 0;
        }
        int i = 1;
        while (i < n.length() && n.charAt(i) >= '0' && n.charAt(i) <= '9') {
            i++;
        }
        if (i == 1) {
            return 0;
        }
        try {
            return Long.parseLong(n.substring(1, i));
        } catch (Exception e) {
            return 0;
        }
    }

    /** 调试时把最近一次响应也写到 /sdcard，方便 adb pull 对比。 */
    public File debugDir() {
        File f = new File(Environment.getExternalStorageDirectory(), "inkdash");
        if (!f.isDirectory()) {
            f.mkdirs();
        }
        return f;
    }
}
