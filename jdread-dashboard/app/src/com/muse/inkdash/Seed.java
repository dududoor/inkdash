package com.muse.inkdash;

/**
 * 必须与 worker/src/seed.js 逐位一致：改了这边就要改那边，
 * 否则服务端算出的日期种子内容（诗词/数独/轮播顺序）和设备端重画的结果不一致，脏区判定就废了。
 */
public final class Seed {
    private Seed() {
    }

    public static long fnv1a(String s) {
        int h = 0x811c9dc5;
        for (int i = 0; i < s.length(); i++) {
            h ^= (int) s.charAt(i);
            h *= 0x01000193;
        }
        return h & 0xffffffffL;
    }

    public static double[] rng(final String key) {
        // 只为拿一个 [0,1) 序列；真正的状态在 Rnd 里
        return new double[] { fnv1a(key) / 4294967296.0 };
    }

    public static final class Rnd {
        private int a;

        Rnd(long seed) {
            this.a = (int) seed;
        }

        public double next() {
            a = a + 0x6d2b79f5;
            int t = (a ^ (a >>> 15)) * (1 | a);
            t = (t + (t ^ (t >>> 7)) * (61 | t)) ^ t;
            return ((t ^ (t >>> 14)) & 0xffffffffL) / 4294967296.0;
        }

        public int below(int n) {
            if (n <= 0) {
                return 0;
            }
            return (int) (next() * n);
        }
    }

    public static Rnd rngOf(String key) {
        return new Rnd(fnv1a(key));
    }

    /** yyyyMMdd（同一时区偏移要和 Worker 一致：+480 分钟）。 */
    public static long dayKey(long nowMs, int tzMinutes) {
        java.util.Calendar c = java.util.Calendar.getInstance();
        c.setTimeInMillis(nowMs + tzMinutes * 60000L);
        c.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return c.get(java.util.Calendar.YEAR) * 10000L
                + (c.get(java.util.Calendar.MONTH) + 1) * 100L
                + c.get(java.util.Calendar.DAY_OF_MONTH);
    }
}
