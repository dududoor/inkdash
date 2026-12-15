package com.muse.inkdash;

import android.graphics.Rect;
import android.util.Log;
import android.view.View;

import java.lang.reflect.Method;

/**
 * 局刷通道。本机 framework 的 android.view.View 被 Onyx 打过补丁，
 * 直接有 refreshScreen(int) / refreshScreen(int,int,int,int,int)，
 * 位域常量来自 android.onyx.ViewUpdateHelper（dexdump 实测值，见下方注释）。
 * 拿不到这两个方法时退回"只 invalidate，让驱动按脏区自己刷"。
 */
public final class Eink {
    private static final String TAG = "inkdash-eink";

    // EINK_WAVEFORM_MODE_{INIT,DU,GC16,GC4,ANIM,AUTO,REAGL} = 0..6, MASK=15
    public static final int WF_INIT = 0;
    public static final int WF_DU = 1;
    public static final int WF_GC16 = 2;
    public static final int WF_AUTO = 5;
    public static final int WF_REAGL = 6;
    // EINK_UPDATE_MODE_PARTIAL=0 / FULL=32, WAIT=64, COMBINE=128, DITHER=256,
    // INVERT=512, CONVERT=1024, DITHER_COLOR_Y1=2048, REAGLD=4096
    public static final int UPDATE_FULL = 32;
    public static final int WAIT = 64;
    public static final int COMBINE = 128;
    public static final int DITHER = 256;
    public static final int Y1 = 2048; // 1 阶灰度：黑白两档，字最锐

    /** 局刷：文字/进度条这种小改动，DU 太脏、GC16 太慢，AUTO 交给驱动判断。 */
    public static final int MODE_PARTIAL = WF_AUTO | DITHER | WAIT;
    /** 整屏刷：清掉前面积累的残影，只在换日/定时/fullAt 时用。 */
    public static final int MODE_FULL = UPDATE_FULL | WF_GC16 | DITHER | WAIT;
    /** 定版：一天一次，深度清屏（含 INIT 波形归位）。 */
    public static final int MODE_RESET = UPDATE_FULL | WF_INIT | DITHER | WAIT;

    private static Method mRegion;
    private static Method mWhole;
    private static boolean probed;

    private Eink() {
    }

    private static void probe() {
        if (probed) {
            return;
        }
        probed = true;
        try {
            mRegion = View.class.getMethod("refreshScreen",
                    int.class, int.class, int.class, int.class, int.class);
            mWhole = View.class.getMethod("refreshScreen", int.class);
            Log.i(TAG, "onyx refreshScreen 可用");
        } catch (Throwable t) {
            Log.w(TAG, "无 vendor refreshScreen，退回脏区: " + t);
            mRegion = null;
            mWhole = null;
        }
    }

    public static boolean hasVendorApi() {
        probe();
        return mRegion != null || mWhole != null;
    }

    public static void whole(View v, int mode) {
        probe();
        if (v == null || mWhole == null) {
            return;
        }
        try {
            mWhole.invoke(v, mode);
        } catch (Throwable t) {
            Log.w(TAG, "whole refresh 失败: " + t);
        }
    }

    public static void region(View v, Rect r, int mode) {
        probe();
        if (v == null || r == null) {
            return;
        }
        if (mRegion == null) {
            whole(v, mode);
            return;
        }
        try {
            mRegion.invoke(v, r.left, r.top, r.width(), r.height(), mode);
        } catch (Throwable t) {
            Log.w(TAG, "region refresh 失败: " + t);
        }
    }

    /** 前光：DeviceController 也是隐藏类，反射调用，失败就什么也不做。 */
    public static void frontLight(android.content.Context c, int value) {
        try {
            Class<?> dc = Class.forName("android.onyx.hardware.DeviceController");
            Object inst = dc.getMethod("getInstance").invoke(null);
            if (value <= 0) {
                dc.getMethod("closeFrontLight", android.content.Context.class).invoke(inst, c);
            } else {
                dc.getMethod("setFrontLightValue", android.content.Context.class, int.class)
                        .invoke(inst, c, value);
            }
        } catch (Throwable t) {
            Log.w(TAG, "前光控制不可用: " + t);
        }
    }

    /** vendor 的 gotoSleep(Context,long)；getInstance 可能是静态入口，也可能直接就是静态方法。 */
    public static boolean gotoSleep(android.content.Context c) {
        try {
            Class<?> dc = Class.forName("android.onyx.hardware.DeviceController");
            java.lang.reflect.Method m = dc.getMethod("gotoSleep",
                    android.content.Context.class, long.class);
            if (java.lang.reflect.Modifier.isStatic(m.getModifiers())) {
                m.invoke(null, c, 0L);
            } else {
                m.invoke(dc.getMethod("getInstance").invoke(null), c, 0L);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "gotoSleep 不可用: " + t);
            return false;
        }
    }
}
