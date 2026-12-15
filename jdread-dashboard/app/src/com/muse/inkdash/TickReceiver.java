package com.muse.inkdash;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.util.Calendar;
import java.util.TimeZone;

/**
 * AlarmManager / 开机自启的共同入口：把大屏页顶到前台并让它自己决定要不要真的刷新。
 * 广播只有 10s 生命周期，所以这里只拉起 Activity，不在广播里联网。
 *
 * 但"顶到前台"要分场合：亮屏且我们自己的页面已经在前台时，再 START 一次等于
 * 把 MainActivity 的空闲计时清零——pollSec 一旦小于 idleSec，单向历就永远切不进去
 * （2026-10-18 就是这么坏的）。前台时时钟回调本来就在按 pollSec 轮询，闹钟只需续链。
 */
public class TickReceiver extends BroadcastReceiver {
    private static final String TAG = "inkdash-tick";

    /**
     * 排下一次唤醒。间隔用上次同步落盘的 pollSec；闹钟一次性，谁触发谁续链。
     *
     * 必须吞异常：实测 16:53:45 厂商休眠切换的进行中，system_server 处理 alarm.set 时
     * 自己抛了 NullPointerException，再经 Binder 回灌到应用侧（栈顶是 Parcel.readException），
     * 没护住就把整个进程带崩——大屏不再刷新，亮屏补刷也跟着没了。
     * 漏排一轮无害：前台有 clockTick 在按 pollSec 轮询，下次 onResume 还会再排一次。
     */
    public static void armTick(Context c) {
        try {
            int pollSec = new Cfg(c).pollSec();
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            PendingIntent pi = PendingIntent.getBroadcast(c, 1,
                    new Intent(c, TickReceiver.class), PendingIntent.FLAG_UPDATE_CURRENT);
            am.set(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + pollSec * 1000L, pi);
        } catch (Exception e) {
            Log.w(TAG, "续排闹钟失败，本轮跳过: " + e);
        }
    }

    @Override
    public void onReceive(Context c, Intent i) {
        armTick(c);
        if ((MainActivity.sResumed || LockActivity.sResumed) && !dayRolled(c)) {
            // 我们自己的页面在前台（含单向历页）：这一轮不用动版面，
            // 动了反而打断空闲计时、还会把单向历页顶回大屏。
            return;
        }
        Log.i(TAG, "定时唤醒 " + (i == null ? "" : i.getAction()));
        try {
            PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
            // 不主动 release：让这块锁自己超时，够 Activity 起来把屏幕内容画完
            pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "inkdash:tick").acquire(15000L);
        } catch (Exception e) {
            Log.w(TAG, "取唤醒锁失败，只把页面顶前台: " + e);
        }
        try {
            c.startActivity(new Intent(c, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                            | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        } catch (Exception e) {
            Log.w(TAG, "拉起失败: " + e);
        }
    }

    /**
     * 快照的 dayKey 和今天（东八区）对不上，说明停在前台的页面（多半是单向历）已经跨日，
     * 得破例顶一次前台让 MainActivity 重新同步、预取新日历。读不到快照同样算跨日。
     */
    private static boolean dayRolled(Context c) {
        Store store = new Store(c);
        String json = store.readText(store.screenFile());
        if (json == null) {
            return true;
        }
        try {
            String day = new JSONObject(json).optString("dayKey");
            if (day.length() == 0) {
                return true;
            }
            Calendar g = Calendar.getInstance(TimeZone.getTimeZone("GMT+08:00"));
            String today = String.format("%04d%02d%02d", g.get(Calendar.YEAR),
                    g.get(Calendar.MONTH) + 1, g.get(Calendar.DAY_OF_MONTH));
            return !today.equals(day);
        } catch (Exception e) {
            return true;
        }
    }
}
