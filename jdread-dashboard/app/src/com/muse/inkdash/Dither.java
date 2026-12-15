package com.muse.inkdash;

/**
 * 16 灰阶误差扩散。面板只有 16 级灰，渐变直接量化会断成一条条色带；先把误差摊给还没画的
 * 邻居再量化，视觉上就能凑出连续过渡。
 *
 * 这个类刻意不碰任何 Android API（只有 int[] 和算术），所以电脑上用 toolchain 里的 JDK
 * 能把同一份源码直接编译跑（见 work/dither-host/），设备上看到的和宿主验证的是同一套数。
 *
 * 定点口径：灰度乘 256 存 int，等级 k*4352（k=0..15，即 0..255 每级 17），全程无浮点无除法。
 * 倍率特意取 256 而不是 16：FS 每次除以 16、Atkinson 除以 8，误差从第一个像素起就始终是
 * 分母的整数倍，位移完全除得尽，不会因"负数向下取整"在平色区累积出偏差。
 */
public final class Dither {
    public static final int OFF = 0;
    public static final int FS = 1;
    public static final int ATKINSON = 2;
    public static final int LEVELS = 16;

    /** 误差缓冲的倍率：255*256 装得下，且 1/16、1/8 权重都除得尽。 */
    private static final int SCALE = 256;
    private static final int STEP = 17 * SCALE;
    private static final int HALF = STEP / 2;
    private static final int CEIL = 255 * SCALE;

    /** 邻居表 {dx, dy, 权重分子, 位移}；dx 会按蛇形方向取反。 */
    private static final int[][] FS_K = {{1, 0, 7, 4}, {-1, 1, 3, 4}, {0, 1, 5, 4}, {1, 1, 1, 4}};
    /** Atkinson（MacPaint 系）：6 个邻居各 1/8，故意丢掉 1/4 误差，所以平色区更干净、边缘更硬。 */
    private static final int[][] ATK_K = {{1, 0, 1, 3}, {2, 0, 1, 3}, {-1, 1, 1, 3},
            {0, 1, 1, 3}, {1, 1, 1, 3}, {0, 2, 1, 3}};

    private Dither() {
    }

    /** 后台下发的字符串转模式；认不出来时用调用方给的默认值，绝不抛异常。 */
    public static int mode(String raw, int def) {
        if (raw == null) {
            return def;
        }
        String s = raw.trim().toLowerCase();
        if ("off".equals(s) || "none".equals(s) || "0".equals(s)) {
            return OFF;
        }
        if ("atkinson".equals(s) || "atk".equals(s) || "2".equals(s)) {
            return ATKINSON;
        }
        if ("fs".equals(s) || "floyd".equals(s) || "steinberg".equals(s) || "1".equals(s)) {
            return FS;
        }
        return def;
    }

    /** Rec.601 亮度，和 MainActivity 里预览/开机图用的 (77,150,29)>>8 同一口径。 */
    public static int luma(int argb) {
        int a = argb >>> 24;
        int r = (argb >> 16) & 255;
        int g = (argb >> 8) & 255;
        int b = argb & 255;
        if (a != 255) {
            // 透明像素先铺白再取亮度：getPixels 给的是非预乘值，直接当黑会把 PNG 的透明区糊成一块墨
            r = (r * a + 255 * (255 - a)) / 255;
            g = (g * a + 255 * (255 - a)) / 255;
            b = (b * a + 255 * (255 - a)) / 255;
        }
        return (77 * r + 150 * g + 29 * b) >> 8;
    }

    /** 就近落到 16 级中的一级（不做扩散）。 */
    public static int nearest(int gray) {
        int k = (gray * SCALE + HALF) / STEP;
        return (k > LEVELS - 1 ? LEVELS - 1 : k) * 17;
    }

    /**
     * 就地处理 w*h 的像素数组：全部变成 0xFFvvvvvv（v 只取 16 个值），mode=OFF 时只量化。
     * alpha 一律置成不透明——输入是铺好背景的整图，没有半透明语义要保留。
     */
    public static void apply(int[] px, int w, int h, int mode) {
        if (px == null || w <= 0 || h <= 0 || px.length < w * h) {
            return;
        }
        int n = w * h;
        if (mode == OFF) {
            for (int i = 0; i < n; i++) {
                px[i] = pack(nearest(luma(px[i])));
            }
            return;
        }
        int[][] kern = mode == ATKINSON ? ATK_K : FS_K;
        int[] err = new int[n];
        for (int y = 0; y < h; y++) {
            // 蛇形扫描：FS 的误差只往一个方向漏，会长成一条条"虫"；隔行反向走能把虫拧散
            boolean lr = (y & 1) == 0;
            int dir = lr ? 1 : -1;
            int base = y * w;
            for (int i = 0; i < w; i++) {
                int x = lr ? i : w - 1 - i;
                int p = base + x;
                int v = luma(px[p]) * SCALE + err[p];
                if (v < 0) {
                    v = 0;
                } else if (v > CEIL) {
                    v = CEIL;
                }
                int k = (v + HALF) / STEP;
                if (k > LEVELS - 1) {
                    k = LEVELS - 1;
                }
                int g = k * 17;
                int e = v - k * STEP;
                px[p] = pack(g);
                for (int j = 0; j < kern.length; j++) {
                    int nx = x + kern[j][0] * dir;
                    if (nx < 0 || nx >= w) {
                        continue;
                    }
                    int ny = y + kern[j][1];
                    if (ny >= h) {
                        continue;
                    }
                    err[ny * w + nx] += (e * kern[j][2]) >> kern[j][3];
                }
            }
        }
    }

    private static int pack(int g) {
        return 0xFF000000 | (g << 16) | (g << 8) | g;
    }
}
