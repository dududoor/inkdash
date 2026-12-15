package com.muse.inkdash;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** 开机自启：网络还没就绪，先让 MainActivity 用本地快照铺屏。必须 public 且独立文件，框架要反射它。 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        Log.i("inkdash-boot", "BOOT_COMPLETED");
        try {
            c.startActivity(new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception e) {
            Log.w("inkdash-boot", "启动失败: " + e);
        }
    }
}
