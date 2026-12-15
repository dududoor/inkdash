package com.muse.inkdash;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.PixelFormat;
import android.os.Bundle;
import android.os.Handler;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;

/**
 * 大屏常驻页。职责只有五件：
 * 拉 screen.json → 比 hash → 让 BoardView 只刷脏带 → 空闲超时切单向历 → 同步推送图。
 * 所有版面与业务判断都在 Worker 侧做完，这里不做二次决策。
 *
 * 电源键归系统：灭屏时厂商 SurfaceFlinger 会画 /data/local/assets/images/standby-N.png，
 * 每按一次换下一张。应用不拦电源键、也不画自己的"屏保"——后台推送图直接替换那批槽位。
 */
public class MainActivity extends Activity {
    private static final String TAG = "inkdash-main";
    private static final long CLOCK_TICK_MS = 15000;
    private static final int FULL_AFTER_PARTIALS = 24;
    private static final int DEFAULT_IDLE_SEC = 300;
    // 云端连续失败后 10 分钟内不再尝试，避免每个轮询周期都白等一次 CDN 超时
    private static final long CLOUD_RETRY_MS = 10 * 60 * 1000L;
    // 本机后台停了以后每轮都要空等 8 秒连接超时：连续两轮不通就先歇 15 分钟再探，
    // 本机重新起来最多等 15 分钟（手动同步会立刻重探）。
    private static final int LOCAL_SKIP_AFTER = 2;
    private static final long LOCAL_RETRY_MS = 15 * 60 * 1000L;
    // 死地址的代价全在连接阶段，所以只收紧连接超时：本机 screen.json 实测 9~15ms 返回，
    // 1.5 秒连不上就是网段不对。读超时仍留 20 秒（跟 Api 默认一致），因为 worker 可能当场重算快照。
    private static final int LOCAL_PROBE_CONNECT_MS = 1500;
    private static final int LOCAL_PROBE_READ_MS = 20000;
    // 2MB 的 dd 正常只要几秒；给到 2 分钟是为了扛 KingRoot 弹窗，再长就该强杀了
    private static final long SU_WAIT_MS = 120000L;

    public static final String ACTION_SET_URL = "com.muse.inkdash.SET_URL";

    private static final File SYS_STANDBY_DIR = new File("/data/local/assets/images");
    private static final String STANDBY_NAME = "standby-%d.png";
    // framework-res 内置 standby-1..3；缺槽会被它顶上，所以少推几张时必须补齐 3 槽。
    private static final int STANDBY_MIN_SLOTS = 3;
    // 熄屏/关机图的厂商横存尺寸：竖版设计逆时针 90° 后的宽高（与厂商 standby-1.png 同向）
    private static final int LAND_W = 1448;
    private static final int LAND_H = 1072;

    private BoardView board;
    private Cfg cfg;
    private Store store;
    private LocalState local;
    private Handler ui;
    private ImageServer imgServer;
    private boolean fetching;
    /** 本地页改系统槽的操作全部串行：交错写会在轮播里留下半套图。 */
    private static final Object imgLock = new Object();
    /** 同一类同步只允许一个线程在跑：见 startOnce()。 */
    private final java.util.Set<String> running = java.util.Collections
            .synchronizedSet(new java.util.HashSet<String>());
    private int partials;
    private long lastFullHour = -1;
    private long lastPollAt;
    private int pollSec = 300;
    private int[] fullAt = new int[] {6, 12, 18};
    private long idleMs = DEFAULT_IDLE_SEC * 1000L;
    private int localFails;
    private long localDownUntil;
    private boolean showingLock;

    /** TickReceiver 用它判断"应用已经在前台"，同进程静态量，不用查系统任务栈。 */
    static volatile boolean sResumed;

    private final Runnable clockTick = new Runnable() {
        public void run() {
            try {
                long now = System.currentTimeMillis();
                pushBattery();
                if (board != null) {
                    board.tickClock(now);
                }
                if (now - lastPollAt >= pollSec * 1000L) {
                    poll(false);
                }
            } catch (Exception e) {
                // 重排原来写在末尾：中途抛异常就没有下一次 tick，屏上时间永远停在坏的那一帧
                Log.w(TAG, "时钟回调异常: " + e);
            } finally {
                ui.postDelayed(this, CLOCK_TICK_MS);
            }
        }
    };

    private final Runnable idleLock = new Runnable() {
        public void run() {
            if (isFinishing() || !sResumed) {
                return; // 已经不在大屏页了（多半是单向历页挂着），别再顶一层
            }
            openLock("无操作 " + (idleMs / 1000) + " 秒");
        }
    };

    private void openLock(String why) {
        showingLock = true;
        Log.i(TAG, why + "，切单向历");
        startActivity(new Intent(MainActivity.this, LockActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
    }

    /** 重新计时。触摸、按键、回到前台都算"有人在用"。 */
    private void armIdle() {
        ui.removeCallbacks(idleLock);
        if (idleMs > 0) {
            ui.postDelayed(idleLock, idleMs);
        }
    }

    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent e) {
        // 在分发前拦一手：任何触摸都重新计时，BoardView 的点位交互照旧
        armIdle();
        return super.dispatchTouchEvent(e);
    }

    /** 电量走粘性广播，registerReceiver(null, filter) 直接拿最后一次值，不用真注册接收器。 */
    private void pushBattery() {
        if (board == null) {
            return;
        }
        try {
            Intent i = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (i == null) {
                return;
            }
            int level = i.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1);
            int scale = i.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100);
            int pct = (level < 0 || scale <= 0) ? -1 : level * 100 / scale;
            int plugged = i.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0);
            // EXTRA_TEMPERATURE 是 0.1℃ 单位的电池本体温标，不是 PMIC。
            // 本机驱动不给力时会报 0 甚至 0.3℃ 这种值，电池不可能那么冷，一律当拿不到不显示。
            int tenth = i.getIntExtra(android.os.BatteryManager.EXTRA_TEMPERATURE, -1);
            int c = Math.round(tenth / 10f);
            board.setBattery(pct, plugged != 0, c >= 5 && c <= 80 ? c : -1);
        } catch (Exception e) {
            Log.w(TAG, "读电量失败: " + e);
        }
    }

    private final BroadcastReceiver urlReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            String u = i.getStringExtra("url");
            if (u != null && u.length() > 0) {
                cfg.setUrl(u);
                board.forget();
                poll(true);
            }
        }
    };

    /**
     * 电源键亮屏后补整屏重绘。
     * 厂商 SurfaceFlinger 在亮/灭屏时把 standby 槽图直写显存，绕开了脏区跟踪：
     * 亮屏时系统只把"变化过的那一条"推给屏，显存底部于是整段留着上一张壁纸
     * （实测分界齐在 col=1240，正好是单向历页底部那条竹子）。
     * 单次补刷不够：厂商亮屏后还会继续改写显存好几秒，见 screenOnReceiver 为什么要打两枪。
     */
    private final Runnable wakeRepaint = new Runnable() {
        public void run() {
            // 单向历挂在上面时别抢：这时候整屏重绘会把已经看不见的大屏页推上屏，闪一下
            if (board == null || !sResumed) {
                return;
            }
            board.repaintAll(System.currentTimeMillis());
            armIdle();
            Log.i(TAG, "亮屏补整屏重绘");
        }
    };

    private final BroadcastReceiver screenOnReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            // 厂商深睡会清掉第三方闹钟，亮屏即续排，别只指望 onResume
            TickReceiver.armTick(c);
            // 两枪：厂商亮屏后好几秒内还在反复改写显存（实测 pan 连翻、内容 ~10s 才稳），
            // 只补一次容易正好撞进它的写入窗口，反而被撕成半屏壁纸半屏页面
            ui.removeCallbacks(wakeRepaint);
            ui.postDelayed(wakeRepaint, 600L);
            ui.postDelayed(wakeRepaint, 4000L);
        }
    };

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        cfg = new Cfg(this);
        partials = cfg.partials(); // "攒 24 次局刷转整刷"要跨重启，不回填的话每次开机都从头攒
        store = new Store(this);
        local = new LocalState(this);
        ui = new Handler();
        getWindow().setFormat(PixelFormat.RGB_565);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_FULLSCREEN);
        board = new BoardView(this);
        board.setLocal(local);
        board.setTapListener(new BoardView.TapListener() {
            public void onStatusTap() {
                board.repaintAll(System.currentTimeMillis());
                poll(true);
            }

            public void onOpenUrl(String url) {
                openUrl(url);
            }
        });
        setContentView(board);
        setScreenRotation();
        applyImmersive();
        killKeyguard();
        pushBattery();

        // 设备自己的图片管理页：同一 Wi-Fi 下浏览器打开 http://<本机IP>:8787/ 就能传图，
        // 不再依赖电脑上那个后端。服务起不来（端口被占）只影响这个页面，屏幕照常。
        imgServer = new ImageServer(this);
        imgServer.start();

        probeSu();
        String cached = store.readText(store.screenFile());
        if (cached != null) {
            try {
                JSONObject s = new JSONObject(cached);
                readPolicy(s);
                local.rollTo(s.optString("dayKey"));
                board.apply(s, System.currentTimeMillis());
                prefetchCard(s);
                syncCalCache(s);
                Log.i(TAG, "先用本地快照铺屏");
            } catch (Exception e) {
                Log.w(TAG, "本地快照不可用: " + e);
            }
        } else {
            board.showStatusLine("还没有成功同步过，等待第一次拉取", System.currentTimeMillis());
        }

        try {
            registerReceiver(urlReceiver, new IntentFilter(ACTION_SET_URL));
            registerReceiver(screenOnReceiver, new IntentFilter(Intent.ACTION_SCREEN_ON));
        } catch (Exception ignored) {
        }
        scheduleAlarm();
        ui.postDelayed(clockTick, 3000);
        armIdle();
        poll(true);
    }

    /** 坐标系：本机竖屏就是 1072x1448，但 4.4 上拿到过横屏 metrics，强制锁竖屏。 */
    private void setScreenRotation() {
        try {
            setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
        } catch (Exception ignored) {
        }
    }

    /**
     * 关掉 keyguard：本机常年插电，4.4 会在"充电 + 灭屏"时自动拉起 Daydream 屏保，
     * 看着就像系统自带的锁屏轮巡，和我们的单向历页抢电源键。
     * 系统侧 screensaver_enabled 已经置 0，这里再从应用侧兜一层。
     */
    private void killKeyguard() {
        try {
            android.app.KeyguardManager km = (android.app.KeyguardManager) getApplicationContext()
                    .getSystemService(KEYGUARD_SERVICE);
            if (km != null) {
                km.newKeyguardLock("inkdash").disableKeyguard();
            }
        } catch (Exception e) {
            Log.w(TAG, "disableKeyguard 失败: " + e);
        }
    }

    private void applyImmersive() {
        try {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LOW_PROFILE | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        } catch (Exception ignored) {
        }
    }

    private void readPolicy(JSONObject s) {
        JSONObject ref = s.optJSONObject("refresh");
        if (ref != null) {
            pollSec = Math.max(30, ref.optInt("pollSec", 300));
            org.json.JSONArray a = ref.optJSONArray("fullAt");
            if (a != null && a.length() > 0) {
                fullAt = new int[a.length()];
                for (int i = 0; i < a.length(); i++) {
                    fullAt[i] = a.optInt(i);
                }
            }
        }
        // 空闲阈值由后台下发：0 表示一直停在信息页不切。旧快照没这个字段就按默认值兜。
        long next = s.optJSONObject("lock") == null ? DEFAULT_IDLE_SEC
                : s.optJSONObject("lock").optInt("idleSec", DEFAULT_IDLE_SEC);
        long ms = Math.max(0, next) * 1000L;
        if (ms != idleMs) {
            idleMs = ms;
            armIdle();
        }
        cfg.pollSec(pollSec); // 闹钟回调里读不到快照，续排间隔靠这份落盘的值
    }

    @Override
    protected void onResume() {
        super.onResume();
        sResumed = true;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        pushBattery();
        ui.postDelayed(clockTick, 1000);
        // 闹钟是一次性的，TickReceiver 自己也会续排；这里再排一次是为了
        // 拿到新 pollSec、以及开机首帧不依赖广播链路
        scheduleAlarm();
        armIdle();
        // 回前台必全刷：不管是从单向历回来，还是从京东读书这类别的页面回来，
        // 屏上都可能留着厂商熄屏 loader 直写显存的 standby 图（局部刷救不回来）
        showingLock = false;
        board.repaintAll(System.currentTimeMillis());
        poll(false);
    }

    @Override
    protected void onPause() {
        super.onPause();
        sResumed = false;
        ui.removeCallbacks(clockTick);
        // 灭屏/进单向历页期间不该再有"空闲→切页"的定时器
        ui.removeCallbacks(idleLock);
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        // 只在真正销毁时停：切到单向历页只是 onPause，图片管理页要一直能开
        if (imgServer != null) {
            imgServer.stop();
        }
        try {
            unregisterReceiver(urlReceiver);
        } catch (Exception ignored) {
        }
        try {
            unregisterReceiver(screenOnReceiver);
        } catch (Exception ignored) {
        }
        ui.removeCallbacks(wakeRepaint);
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        // JDRead1 没有实体菜单键，音量键留着做"立刻同步"这种现场操作
        if (code == KeyEvent.KEYCODE_VOLUME_UP) {
            armIdle();
            poll(true);
            return true;
        }
        return super.onKeyDown(code, e);
    }

    // ---------------------------------------------------------------- 同步
    /** 排队一次"稍后同步"：原图命令/上报生成后不用干等 5 分钟轮询。 */
    private final Runnable reportPoll = new Runnable() {
        public void run() {
            if (fetching) {
                ui.postDelayed(this, 3000);
                return;
            }
            poll(true);
        }
    };

    private void pollSoon() {
        ui.removeCallbacks(reportPoll);
        ui.postDelayed(reportPoll, 3000);
    }

    /**
     * 每轮同步都会调一次这些"往下写盘 / 往上取图"的活。同名任务上一次还没跑完就跳过本轮：
     *  - 开机图那条线程若卡在 su / dd 上，下一轮再起一条就等于两个进程往同一段 eMMC 裸区写，
     *    写完回读校验也救不回来（谁后落盘谁赢），屏上直接花掉；
     *  - 离线日历更常见：某天上游慢，5 分钟一轮再叠一条线程会把同一张图重复敲上游好几遍。
     * 异常一律兜住，线程死了也要把名字腾出来，否则这个锁会永久占着。
     */
    private void startOnce(final String name, final Runnable body) {
        if (!running.add(name)) {
            Log.i(TAG, name + " 还在跑，本轮跳过");
            return;
        }
        new Thread(new Runnable() {
            public void run() {
                try {
                    body.run();
                } catch (Exception e) {
                    Log.w(TAG, name + " 线程异常: " + e);
                } finally {
                    running.remove(name);
                }
            }
        }, name).start();
    }

    private void poll(final boolean fromUser) {
        if (fetching) {
            return;
        }
        fetching = true;
        lastPollAt = System.currentTimeMillis();
        Thread t = new Thread(new Runnable() {
            public void run() {
                try {
                    runPoll(fromUser);
                } catch (Exception e) {
                    // 兜不住就静默死掉：fetching 永远为 true，设备从此不再同步，只能重启进程
                    Log.w(TAG, "同步线程异常，本轮按失败收尾：" + e);
                    ui.post(new Runnable() {
                        public void run() {
                            onFetchFail(fromUser);
                        }
                    });
                } finally {
                    fetching = false;
                }
            }
        }, "poll");
        try {
            t.start();
        } catch (Throwable e) {
            // start() 自己失败（老机器上多半是内存/句柄耗尽）时 run() 一次也没跑过，
            // 里面那个 finally 不会执行，只能在外面放回 false
            fetching = false;
            Log.w(TAG, "同步线程起不来，本轮放弃：" + e);
        }
    }

    private void runPoll(final boolean fromUser) {
        long t0 = System.currentTimeMillis();
        // 本机永远是控制面：图片指令、云端开关、扫码地址都只从这一份里读。
        // 但本机后台停着的时候每轮都白等一次连接超时，所以连续失败后先歇一会儿再探。
        final boolean localDue = fromUser || System.currentTimeMillis() >= localDownUntil;
        String localBody = null;
        String localHit = null;
        if (localDue) {
            // 换过网络以后 prefs 里那条会一直指向旧网段，所以逐个候选探，探通用赢家覆盖 prefs：
            // baseUrl() 是从 url() 推的，覆盖之后单向历那些相对路径才跟着搬到新地址。
            String[] cands = cfg.localCandidates();
            for (String cand : cands) {
                String body = Api.getText(withDevice(cand), LOCAL_PROBE_CONNECT_MS, LOCAL_PROBE_READ_MS);
                if (screenOf(body) != null) {
                    localBody = body;
                    localHit = cand;
                    break;
                }
            }
        }
        JSONObject localScreen = screenOf(localBody);
        if (localDue) {
            if (localScreen != null) {
                localFails = 0;
                localDownUntil = 0;
                if (!localHit.equals(cfg.url())) {
                    Log.i(TAG, "本机后台地址改用 " + localHit);
                    cfg.setUrl(localHit);
                }
            } else if (++localFails >= LOCAL_SKIP_AFTER) {
                localDownUntil = System.currentTimeMillis() + LOCAL_RETRY_MS;
                Log.w(TAG, "本机连续 " + localFails + " 轮不可达，先跳过本机 "
                        + (LOCAL_RETRY_MS / 60000) + " 分钟再探");
            }
        }

        boolean cloudOn = cfg.cloudOn();
        String cloudUrl = cfg.cloudUrl();
        if (localScreen != null) {
            JSONObject cl = localScreen.optJSONObject("cloud");
            if (cl != null) {
                boolean nOn = cl.optBoolean("on", false);
                String nUrl = cl.optString("url", "").trim();
                if (nOn != cloudOn || !nUrl.equals(cloudUrl)) {
                    cfg.cloudDownUntil(0); // 后台改了开关/地址，冷却立即作废
                }
                cloudOn = nOn;
                cloudUrl = nUrl;
                cfg.cloudOn(nOn);
                cfg.cloudUrl(nUrl);
            }
        }

        String cloudBody = null;
        boolean cloudDue = cloudOn && isHttpUrl(cloudUrl)
                && System.currentTimeMillis() >= cfg.cloudDownUntil();
        if (cloudDue) {
            // CDN 挂掉时别用默认 20 秒读超时拖住整轮：5 秒连接 + 8 秒读
            long c0 = System.currentTimeMillis();
            cloudBody = Api.getText(withDevice(cloudUrl), 5000, 8000);
            JSONObject cloudScreen = screenOf(cloudBody);
            // 秒失败（连 Wi-Fi 握手都没走完）多半是刚唤醒、无线还没连上，不代表云端挂了。
            // 真进 10 分钟冷却的话，一睁眼就是十分钟旧内容，所以先等无线醒一下再试一次。
            boolean fastFail = cloudScreen == null && System.currentTimeMillis() - c0 < 1500;
            if (fastFail) {
                Log.w(TAG, "云端秒失败，多半是唤醒时无线还没连上；8 秒后重试");
                try {
                    Thread.sleep(8000);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                }
                c0 = System.currentTimeMillis();
                cloudBody = Api.getText(withDevice(cloudUrl), 5000, 8000);
                cloudScreen = screenOf(cloudBody);
                fastFail = cloudScreen == null && System.currentTimeMillis() - c0 < 1500;
            }
            if (cloudScreen == null) {
                cloudBody = null;
                // 秒失败不设冷却：下一轮（pollSec，默认 5 分钟）就再来；真超时才认云端挂了
                if (!fastFail) {
                    cfg.cloudDownUntil(System.currentTimeMillis() + CLOUD_RETRY_MS);
                    Log.w(TAG, "云端不可用，本轮回退本机；" + (CLOUD_RETRY_MS / 60000) + " 分钟后再试");
                } else {
                    Log.w(TAG, "云端仍不可达，不设冷却，下一轮再试");
                }
            } else if (localScreen != null
                    && !localScreen.optString("dayKey").equals(cloudScreen.optString("dayKey"))) {
                // 静态包落后一天会把整屏日期画错，宁可不用；本机这份就在手上
                cloudBody = null;
                cfg.cloudDownUntil(System.currentTimeMillis() + CLOUD_RETRY_MS);
                Log.w(TAG, "云端快照 dayKey 与本机不一致，本轮回退本机");
            } else {
                cfg.cloudDownUntil(0);
            }
            Log.i(TAG, "云端" + (cloudBody == null ? "失败" : "成功") + " " + cloudUrl
                    + " " + (System.currentTimeMillis() - t0) + "ms");
        }

        if (localScreen == null && cloudBody == null) {
            ui.post(new Runnable() {
                public void run() {
                    onFetchFail(fromUser);
                }
            });
            return;
        }
        final String l = localScreen != null ? localBody : null;
        final String c = cloudBody;
        ui.post(new Runnable() {
            public void run() {
                onFetchOk(l, c, fromUser);
            }
        });
    }

    private static boolean isHttpUrl(String u) {
        return u != null && (u.startsWith("http://") || u.startsWith("https://"));
    }

    /** 解析并做最小形状校验：没有 bands 的 JSON 不是 screen.json。 */
    private static JSONObject screenOf(String body) {
        if (body == null) {
            return null;
        }
        try {
            JSONObject s = new JSONObject(body);
            JSONArray b = s.optJSONArray("bands");
            return b != null && b.length() > 0 ? s : null;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 云端只提供正文；lock（熄屏图/原图槽/开机图/单向历）与 refresh 仍用本机，
     * 这样上云时图片指令、轮询节奏和空闲切页都跟本机时期完全一致。
     */
    private static JSONObject mergeCloud(JSONObject local, JSONObject cloud) {
        if (local == null) {
            return cloud;
        }
        try {
            JSONObject out = new JSONObject(cloud.toString());
            JSONObject lock = local.optJSONObject("lock");
            if (lock != null) {
                out.put("lock", lock);
            }
            JSONObject refresh = local.optJSONObject("refresh");
            if (refresh != null) {
                out.put("refresh", refresh);
            }
            return out;
        } catch (Exception e) {
            return local;
        }
    }

    /**
     * 本机不可达时把单向历接到云端：只动 lock.url / lock.cal 与日历缓存。
     * standby/shutdown/boot/local 仍沿用盘上那份上次本机同步的指令——云上没有设备图，
     * 拿云端的空清单去执行会把熄屏槽删光。
     * 必须落盘：单向历页读的是盘上快照，不落盘它就一直停在本机最后一次同步的日期。
     */
    private void adoptCloudCalendar(JSONObject s) {
        try {
            JSONObject lock = s.optJSONObject("lock");
            if (lock == null) {
                return;
            }
            JSONObject cloud = s.optJSONObject("cloud");
            String origin = originOf(cloud == null ? "" : cloud.optString("url", ""));
            if (origin.length() == 0) {
                origin = originOf(cfg.cloudUrl());
            }
            if (origin.length() == 0) {
                return;
            }
            JSONObject cal = lock.optJSONObject("cal");
            if (cal != null) {
                cal.put("url", absolute(origin, cal.optString("url", "/card.jpg?d=")));
            }
            lock.put("url", absolute(origin, lock.optString("url", "/card.jpg")));
            String body = s.toString();
            JSONArray days = cal == null ? null : cal.optJSONArray("days");
            if (!body.equals(store.readText(store.screenFile()))) {
                store.writeText(store.screenFile(), body);
                Log.i(TAG, "单向历改用云端 " + origin + " 预取 "
                        + (days == null ? 0 : days.length()) + " 天");
            }
            prefetchCard(s);
            syncCalCache(s);
        } catch (Exception e) {
            Log.w(TAG, "单向历切云端失败，保持原状: " + e);
        }
    }

    private static String originOf(String url) {
        if (url == null) {
            return "";
        }
        int i = url.indexOf("://");
        if (i <= 0) {
            return "";
        }
        int slash = url.indexOf('/', i + 3);
        return slash < 0 ? url : url.substring(0, slash);
    }

    private static String absolute(String origin, String u) {
        if (u.length() == 0 || u.startsWith("http://") || u.startsWith("https://")) {
            return u;
        }
        return origin + (u.startsWith("/") ? u : "/" + u);
    }

    /** 本机 Wi-Fi 地址（没连上返回空串）。WifiManager 给的是小端 int，得自己拼四段。 */
    private String lanIp() {
        long now = System.currentTimeMillis();
        if (now < ipCacheAt + 60000L) {
            return ipCache;
        }
        ipCache = "";
        try {
            android.net.wifi.WifiManager wm = (android.net.wifi.WifiManager)
                    getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && wm.isWifiEnabled()) {
                int ip = wm.getConnectionInfo().getIpAddress();
                if (ip != 0) {
                    ipCache = (ip & 255) + "." + ((ip >> 8) & 255) + "."
                            + ((ip >> 16) & 255) + "." + ((ip >> 24) & 255);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "取本机 IP 失败: " + e);
        }
        ipCacheAt = now;
        return ipCache;
    }

    private static String ipCache = "";
    private static long ipCacheAt;

    /**
     * 设备实况只需要两样：管理页地址和本机清单张数。前者让配置页拼出
     * "打开设备管理页"的链接，后者让屏脚写"本机管理 N 张"。张数走 ln，
     * IP 探测失败时只报张数，屏脚不会因此退回"未推送"。
     */
    private String withDevice(String url) {
        String q = "ln=" + imgItems().size();
        String ip = lanIp();
        if (ip.length() > 0) {
            q = "d=" + ip + "&dp=" + ImageServer.PORT + "&" + q;
        }
        return url + (url.indexOf('?') >= 0 ? "&" : "?") + q;
    }

    String imgAddr() {
        String ip = lanIp();
        return (ip.length() == 0 ? "设备IP" : ip) + ":" + ImageServer.PORT;
    }

    /**
     * "每日零点抓取"落到实处：每次同步后在后台把当天的单向历落到缓存，
     * 空闲切到单向历页时直接读盘，不会先闪一张"还没取到"。已在缓存里时 cacheCard 自己短路。
     */
    private void prefetchCard(final JSONObject s) {
        final String url = LockActivity.cardUrl(cfg, s);
        final long key = LockActivity.dayOf(s);
        final String ver = LockActivity.calStr(s, "ver");
        if (url.length() == 0) {
            return;
        }
        startOnce("card-prefetch", new Runnable() {
            public void run() {
                boolean ok = LockActivity.cacheCard(store, url, key, ver);
                Log.i(TAG, "预取单向历 c" + key + " v" + ver + " -> " + ok);
                if (ok) {
                    // 顺手把抖动的成品图也算好：进页直接读缓存，不在屏上留那 1 秒多空白。
                    LockActivity.warmGray(store, key, ver, LockActivity.ditherOf(s));
                }
            }
        });
    }


    /** 彻底清除私有主池：连 done 标记一起删；删不干净就下一轮重试，绝不上报成功。 */
    private boolean purgeStandbyMaster() {
        File[] fs = store.standbyBackupDir().listFiles();
        int n = 0;
        if (fs != null) {
            for (int i = 0; i < fs.length; i++) {
                if (fs[i].delete()) {
                    n++;
                }
            }
        }
        File[] left = store.standbyBackupDir().listFiles();
        if (left != null && left.length > 0) {
            Log.w(TAG, "彻底清除原图：主池还剩 " + left.length + " 个文件删不掉");
            return false;
        }
        Log.i(TAG, "已彻底清除原图主池（" + n + " 个文件）");
        return true;
    }

    /** 删掉系统 standby 槽，露出 framework-res 自带的厂商图；有槽没删掉就返回 false 等下一轮。 */
    private boolean clearStandbySlots(String why) {
        int removed = 0;
        File[] cur = SYS_STANDBY_DIR.listFiles();
        if (cur != null) {
            for (int i = 0; i < cur.length; i++) {
                if (standbyIndex(cur[i].getName()) >= 1 && cur[i].delete()) {
                    removed++;
                }
            }
        }
        int remain = 0;
        File[] left = SYS_STANDBY_DIR.listFiles();
        if (left != null) {
            for (int i = 0; i < left.length; i++) {
                if (standbyIndex(left[i].getName()) >= 1) {
                    remain++;
                }
            }
        }
        if (remain > 0) {
            Log.w(TAG, why + "：还有 " + remain + " 个槽删不掉，下一轮重试");
            return false;
        }
        cfg.standbyVer("");
        Log.i(TAG, why + "：清掉 " + removed + " 个槽，回厂商内置图");
        return true;
    }


    /**
     * 按常驻主池重建系统槽：主池有几张就写几张，少于 3 张时循环补满；
     * 主池空了则清掉全部槽位，露出 framework-res 自带的 3 张厂商图。
     * 主池（files/standby-backup）只有用户在设备页「彻底清除原图」才会消失。
     */
    private boolean restoreStandbySlots() {
        File dir = store.standbyBackupDir();
        File marker = new File(dir, "done");
        if (!marker.isFile()) {
            if (cfg.standbyOriginalsPurged()) {
                // 主池被用户彻底清除后撤推送：直接清槽，绝不把推送图/厂商图收编成原图
                return clearStandbySlots("原图主池已彻底清除");
            }
            if (cfg.standbyVer().length() > 0) {
                // 推送过却没有主池：宁可不动，也绝不把盘上的推送图冒充原图收编
                Log.w(TAG, "恢复熄屏原图：主池缺失，拒绝把当前槽当原图");
                return false;
            }
            if (!ensureStandbyBackup(false)) {
                Log.w(TAG, "恢复熄屏原图：主池备份失败，下一轮重试");
                return false;
            }
        }
        java.util.ArrayList<File> kept = new java.util.ArrayList<File>(masterFiles().values());
        if (kept.isEmpty()) {
            return clearStandbySlots("主池里没有原图");
        }
        int slots = Math.max(kept.size(), STANDBY_MIN_SLOTS);
        for (int i = 0; i < slots; i++) {
            File src = kept.get(i % kept.size());
            byte[] data = store.readBytes(src);
            if (data == null || data.length < 1024) {
                Log.w(TAG, "主池 " + src.getName() + " 读不出来，停止重建");
                return false;
            }
            File slot = new File(SYS_STANDBY_DIR, String.format(STANDBY_NAME, i + 1));
            if (!installSlot(slot, data)) {
                Log.w(TAG, "重建槽 " + slot.getName() + " 失败，下一轮重试");
                return false;
            }
        }
        int extra = 0;
        File[] cur = SYS_STANDBY_DIR.listFiles();
        if (cur != null) {
            for (int i = 0; i < cur.length; i++) {
                if (standbyIndex(cur[i].getName()) > slots && cur[i].delete()) {
                    extra++;
                }
            }
        }
        cfg.standbyVer("");
        Log.i(TAG, "按主池重建 " + kept.size() + " 张 -> " + slots + " 槽，清多余 "
                + extra + " 个；主池保留");
        return true;
    }

    /** 主池里按槽号升序排好的原图；数字排序，避免 standby-10 排到 standby-2 前面。 */
    private java.util.TreeMap<Integer, File> masterFiles() {
        java.util.TreeMap<Integer, File> map = new java.util.TreeMap<Integer, File>();
        File[] fs = store.standbyBackupDir().listFiles();
        if (fs != null) {
            for (int i = 0; i < fs.length; i++) {
                int idx = standbyIndex(fs[i].getName());
                if (idx >= 1 && fs[i].length() >= 1024) {
                    map.put(idx, fs[i]);
                }
            }
        }
        return map;
    }

    private int liveSlotCount() {
        int n = 0;
        File[] fs = SYS_STANDBY_DIR.listFiles();
        if (fs != null) {
            for (int i = 0; i < fs.length; i++) {
                if (standbyIndex(fs[i].getName()) >= 1) {
                    n++;
                }
            }
        }
        return n;
    }

    /**
     * 首写前的全量备份；目录读不到或任何一张备份失败都返回 false（宁可不写）。
     * forScan 只由后台「扫描设备」触发：彻底清除过主池后，普通推送/恢复绝不重新收编，
     * 只有用户明确扫描时才允许把盘上的新原图收进主池。
     */
    private boolean ensureStandbyBackup(boolean forScan) {
        File dir = store.standbyBackupDir();
        if (standbyBackupDone()) {
            return true;
        }
        if (cfg.standbyOriginalsPurged() && !forScan) {
            Log.i(TAG, "原图主池已彻底清除，跳过自动备份");
            return true;
        }
        File[] fs = SYS_STANDBY_DIR.listFiles();
        if (fs == null) {
            return false;
        }
        File[] stale = dir.listFiles();
        if (stale != null) {
            for (int i = 0; i < stale.length; i++) {
                stale[i].delete();
            }
        }
        int n = 0;
        for (int i = 0; i < fs.length; i++) {
            if (standbyIndex(fs[i].getName()) < 1) {
                continue;
            }
            byte[] data = store.readBytes(fs[i]);
            if (data == null || data.length < 1024) {
                Log.w(TAG, "备份原槽 " + fs[i].getName() + " 读取失败，放弃本次覆盖");
                return false;
            }
            File b = new File(dir, fs[i].getName());
            store.write(b, data);
            if (!b.isFile() || b.length() != data.length) {
                return false;
            }
            n++;
        }
        if (n == 0) {
            // 盘上没有可收编的原图：不写 done，以后用户真刷入原图再扫描时还能重新接管
            new File(dir, "done").delete();
            Log.i(TAG, "设备当前没有原图槽可备份");
            return true;
        }
        store.writeText(new File(dir, "done"), n + "\n");
        cfg.standbyOriginalsPurged(false);
        Log.i(TAG, "已备份原熄屏图 " + n + " 张 -> files/standby-backup");
        return true;
    }

    private boolean standbyBackupDone() {
        return new File(store.standbyBackupDir(), "done").isFile();
    }

    private static int standbyIndex(String name) {
        if (!name.startsWith("standby-") || !name.endsWith(".png")) {
            return -1;
        }
        String mid = name.substring(8, name.length() - 4);
        if (mid.length() == 0 || mid.length() > 3) {
            return -1;
        }
        for (int i = 0; i < mid.length(); i++) {
            if (mid.charAt(i) < '0' || mid.charAt(i) > '9') {
                return -1;
            }
        }
        return Integer.parseInt(mid);
    }

    /**
     * 原子替换系统槽。原文件属 vendor（uid 19000、755），应用既改不了也截不断，
     * 只能借 777 目录的写权限做 unlink/rename；同目录 .new -> rename 还能避免"槽位短暂消失"。
     * 写完 chmod 0644：SurfaceFlinger 以 system 身份读，600 会静默回退默认图。
     */
    private boolean installSlot(File slot, byte[] data) {
        File tmp = new File(slot.getParentFile(), slot.getName() + ".new");
        store.write(tmp, data);
        if (!tmp.isFile() || tmp.length() != data.length) {
            tmp.delete();
            return false;
        }
        boolean renamed = tmp.renameTo(slot);
        if (!renamed && slot.isFile()) {
            slot.delete();
            renamed = tmp.renameTo(slot);
        }
        if (!renamed) {
            tmp.delete();
            return false;
        }
        return slot.isFile() && slot.length() == data.length && slot.setReadable(true, false);
    }

    /**
     * 单向历离线批量下载：worker 已把未来若干天的真图（占位除外）预存好，
     * 按 lock.cal.days 清单缺哪天补哪天，落到与单向历页同一套 cal/&lt;dayKey&gt;.jpg 缓存。
     * 已在盘上的天 cacheCard 自己短路，一个请求都不发；等那天真到了，锁屏直接读本地、不再敲上游。
     */
    private void syncCalCache(final JSONObject s) {
        final JSONObject lock = s.optJSONObject("lock");
        final JSONObject cal = lock == null ? null : lock.optJSONObject("cal");
        final JSONArray days = cal == null ? null : cal.optJSONArray("days");
        if (days == null || days.length() == 0) {
            return;
        }
        final String tpl = cal.optString("url", "/card.jpg?d=");
        startOnce("cal-sync", new Runnable() {
            public void run() {
                int have = 0, want = 0;
                for (int i = 0; i < days.length(); i++) {
                    String dk = days.optString(i);
                    if (!dk.matches("\\d{8}")) {
                        continue;
                    }
                    want++;
                    long key;
                    try {
                        key = Long.parseLong(dk);
                    } catch (Exception e) {
                        continue;
                    }
                    String u = (tpl.startsWith("http://") || tpl.startsWith("https://"))
                            ? tpl + dk
                            : cfg.baseUrl() + (tpl.startsWith("/") ? tpl : "/" + tpl) + dk;
                    if (LockActivity.cacheCard(store, u, key, LockActivity.calVerFor(s, dk))) {
                        have++;
                    }
                }
                Log.i(TAG, "单向历离线缓存 " + have + "/" + want + " 天已就位");
            }
        });
    }

    private static File shutdownSlot() {
        return new File(SYS_STANDBY_DIR, "shutdown.png");
    }

    private boolean resetShutdownImage() {
        File slot = shutdownSlot();
        boolean gone = !slot.isFile() || slot.delete();
        Log.i(TAG, "关机画面恢复默认：" + (gone ? "覆盖文件已删除" : "删除失败（目录权限？）"));
        return gone;
    }

    /** 原图 -> 厂商开机 BMP；解码/构图失败返回 null。 */
    private static byte[] buildBootSplash(byte[] data) {
        android.graphics.Bitmap src = android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length);
        if (src == null) {
            Log.w(TAG, "开机图解码失败");
            return null;
        }
        float sc = Math.min(1072f / src.getWidth(), 1448f / src.getHeight());
        android.graphics.Matrix fit = new android.graphics.Matrix();
        fit.setScale(sc, sc);
        fit.postTranslate((1072f - src.getWidth() * sc) / 2f, (1448f - src.getHeight() * sc) / 2f);
        android.graphics.Matrix rot = new android.graphics.Matrix();
        rot.setValues(new float[]{0, 1, 0, -1, 0, 1072, 0, 0, 1});
        android.graphics.Matrix total = new android.graphics.Matrix();
        total.setConcat(rot, fit);
        android.graphics.Bitmap canvasBmp = android.graphics.Bitmap.createBitmap(1448, 1072, android.graphics.Bitmap.Config.RGB_565);
        android.graphics.Canvas cs = new android.graphics.Canvas(canvasBmp);
        cs.drawColor(android.graphics.Color.WHITE);
        cs.drawBitmap(src, total, null);
        src.recycle();
        byte[] splash = buildSplashBmp(canvasBmp);
        canvasBmp.recycle();
        return splash;
    }

    /** 把拼好的 BMP 写进 eMMC 裸区并回读校验；需要 root 且已有出厂备份。 */
    private boolean writeBootSplash(byte[] splash) {
        File factory = new File(store.bootDir(), "factory.bin");
        if (!factory.isFile() || factory.length() != 2 * 1048576) {
            java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
            int code = suRun("dd if=/dev/block/mmcblk0 bs=1048576 skip=3 count=2 of=" + factory.getAbsolutePath() + "; chmod 666 " + factory.getAbsolutePath(), o);
            if (code != 0 || factory.length() != 2 * 1048576) {
                Log.w(TAG, "出厂裸区备份失败 code=" + code + " out=" + o);
                return false; // 没有备份绝不写
            }
            Log.i(TAG, "出厂开机图已备份 2MB -> files/bootlogo/factory.bin");
        }
        // 厂商的 eMMC 写保护开关：非 0 时 dd 会静默失败
        try {
            Process p = new ProcessBuilder("getprop", "sys.onyx.locked").start();
            String wp = new String(readAll(p), "UTF-8").trim();
            if (!"0".equals(wp)) {
                Log.i(TAG, "sys.onyx.locked=" + wp + "，尝试经 su 清零");
                suRun("setprop sys.onyx.locked 0", new java.io.ByteArrayOutputStream());
            }
        } catch (Exception e) {
            Log.w(TAG, "wp 检查失败（继续试写）: " + e);
        }
        File newBmp = bootSlot();
        store.write(newBmp, splash);
        // store.write 吞异常，落盘不完整也得自己核对：dd 会照写不误，
        // 短进去的那段就是上一版的残留，开机图直接花掉（回读校验也救不回来）
        if (newBmp.length() != splash.length) {
            Log.w(TAG, "new.bmp 落盘 " + newBmp.length() + " != " + splash.length + "，放弃写 eMMC");
            return false;
        }
        java.io.ByteArrayOutputStream w = new java.io.ByteArrayOutputStream();
        int code = suRun("dd if=" + newBmp.getAbsolutePath() + " bs=1048576 seek=3 of=/dev/block/mmcblk0 conv=notrunc; sync", w);
        if (code != 0) {
            Log.w(TAG, "开机图写入 dd 失败 code=" + code + " out=" + w);
            return false;
        }
        File vfy = new File(store.bootDir(), "verify.bin");
        if (vfy.isFile()) {
            vfy.delete();
        }
        suRun("dd if=/dev/block/mmcblk0 bs=1048576 skip=3 count=2 of=" + vfy.getAbsolutePath() + "; chmod 666 " + vfy.getAbsolutePath(), new java.io.ByteArrayOutputStream());
        byte[] back = store.readBytes(vfy);
        boolean ok = back != null && back.length == 2 * 1048576;
        if (ok) {
            for (int i = 0; i < splash.length; i++) {
                if (back[i] != splash[i]) {
                    ok = false;
                    Log.w(TAG, "回读校验在第 " + i + " 字节不一致");
                    break;
                }
            }
        } else {
            Log.w(TAG, "回读失败 null/尺寸不对");
        }
        Log.i(TAG, "开机图写入 " + (ok ? "成功（重启生效）" : "失败，不记账下一轮重试"));
        return ok;
    }

    /** 用出厂备份把裸区写回去；备份不在就只清账、绝不动裸区。 */
    private boolean restoreFactory() {
        File factory = new File(store.bootDir(), "factory.bin");
        if (!factory.isFile() || factory.length() != 2 * 1048576) {
            Log.w(TAG, "恢复出厂开机图：没有备份可用，跳过（裸区保持现状）");
            return false;
        }
        java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
        int code = suRun("dd if=" + factory.getAbsolutePath() + " bs=1048576 seek=3 count=2 of=/dev/block/mmcblk0 conv=notrunc; sync", o);
        boolean ok = code == 0;
        if (ok) {
            File vfy = new File(store.bootDir(), "verify.bin");
            if (vfy.isFile()) {
                vfy.delete();
            }
            suRun("dd if=/dev/block/mmcblk0 bs=1048576 skip=3 count=2 of=" + vfy.getAbsolutePath() + "; chmod 666 " + vfy.getAbsolutePath(), new java.io.ByteArrayOutputStream());
            byte[] back = store.readBytes(vfy);
            byte[] want = store.readBytes(factory);
            ok = back != null && want != null && back.length == want.length;
            if (ok) {
                for (int i = 0; i < back.length; i++) {
                    if (back[i] != want[i]) {
                        ok = false;
                        break;
                    }
                }
            }
        }
        Log.i(TAG, "恢复出厂开机图 " + (ok ? "成功（重启生效）" : "失败 code=" + code + "，下一轮重试"));
        if (ok) {
            cfg.bootVer("");
        }
        return ok;
    }

    // ------------------------------------------------ 设备本地图片管理（ImageServer 的宿主）
    /** 本地清单最多几张：再多浏览器列表和整批渲染都不划算（与后台预览上限同口径）。 */
    private static final int IMG_MAX_ITEMS = 24;
    private static final long IMG_MIN_BYTES = 1024;
    private static final long IMG_MAX_BYTES = 3 * 1024 * 1024;
    private static final String IMG_INDEX = "standby.json";

    /** 本地清单的一项：id 就是落盘文件名，name 只用于页面显示。 */
    private static final class ImgItem {
        final String id;
        final String name;

        ImgItem(String id, String name) {
            this.id = id;
            this.name = name;
        }
    }

    /** 设备管理页本体（assets/imgadmin.html，随 APK 打包）。 */
    byte[] imgPage() {
        try {
            java.io.InputStream in = getAssets().open("imgadmin.html");
            java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                b.write(buf, 0, n);
            }
            in.close();
            return b.toByteArray();
        } catch (Exception e) {
            Log.w(TAG, "管理页读取失败: " + e);
            return "<!doctype html><meta charset=utf-8><h1>管理页缺失</h1>"
                    .getBytes();
        }
    }

    private File imgRaw(String id) {
        return new File(store.imgStandbyDir(), id + ".img");
    }

    private File imgRendered(String id, int dither) {
        return new File(store.imgRenderedDir(), id + "-" + ditherKey(dither) + ".png");
    }

    private File imgShutdownRaw() {
        return new File(store.imgDir(), "shutdown.img");
    }

    private File imgBootRaw() {
        return new File(store.imgDir(), "boot.img");
    }

    /**
     * 开机图的"当前生效副本"在 eMMC 裸区、不是文件，所以本地原图缺失时退回最近一次写进去的
     * 那张 BMP（writeBootSplash 落盘的 new.bmp，已核对与裸区回读逐字节一致）。
     * 关机图有系统槽 shutdown.png 可退，开机图原先退的是 null，页面就一直没预览。
     */
    private File bootSlot() {
        return new File(store.bootDir(), "new.bmp");
    }

    private File imgThumbFile(String key) {
        return new File(store.imgThumbDir(), key + ".jpg");
    }

    /** 原图与槽横版两种缓存都要清，否则换源后页面还拿着旧方向的图。 */
    private void dropThumb(String key) {
        imgThumbFile(key).delete();
        imgThumbFile(key + "-r").delete();
    }

    private static String ditherKey(int d) {
        return d == Dither.ATKINSON ? "atk" : (d == Dither.OFF ? "off" : "fs");
    }

    /** 抖动档跟云端设置走：本地页不另设一套，免得两个页面对不上。 */
    private int currentDither() {
        JSONObject s = screenOf(store.readText(store.screenFile()));
        JSONObject lock = s == null ? null : s.optJSONObject("lock");
        return Dither.mode(lock == null ? null : lock.optString("dither"), Dither.FS);
    }

    private java.util.List<ImgItem> imgItems() {
        java.util.ArrayList<ImgItem> out = new java.util.ArrayList<ImgItem>();
        String raw = store.readText(new File(store.imgDir(), IMG_INDEX));
        if (raw == null) {
            return out;
        }
        try {
            JSONArray a = new JSONObject(raw).optJSONArray("items");
            for (int i = 0; a != null && i < a.length(); i++) {
                JSONObject it = a.optJSONObject(i);
                String id = it == null ? "" : it.optString("id", "");
                if (!idOk(id) || !imgRaw(id).isFile()) {
                    continue;
                }
                out.add(new ImgItem(id, it.optString("name", "未命名")));
            }
        } catch (Exception e) {
            Log.w(TAG, "本地清单解析失败: " + e);
        }
        return out;
    }

    private void imgSaveIndex(java.util.List<ImgItem> items) {
        try {
            JSONObject o = new JSONObject();
            JSONArray a = new JSONArray();
            for (int i = 0; i < items.size(); i++) {
                JSONObject x = new JSONObject();
                x.put("id", items.get(i).id);
                x.put("name", items.get(i).name);
                a.put(x);
            }
            o.put("items", a);
            o.put("at", System.currentTimeMillis());
            store.writeText(new File(store.imgDir(), IMG_INDEX), o.toString());
        } catch (Exception e) {
            Log.w(TAG, "本地清单写入失败: " + e);
        }
    }

    private static boolean idOk(String id) {
        if (id == null || id.length() == 0 || id.length() > 20) {
            return false;
        }
        for (int i = 0; i < id.length(); i++) {
            if (id.charAt(i) < '0' || id.charAt(i) > '9') {
                return false;
            }
        }
        return true;
    }

    private String newId() {
        long t = System.currentTimeMillis();
        while (imgRaw(String.valueOf(t)).isFile()) {
            t++;
        }
        return String.valueOf(t);
    }

    /** 浏览器给的文件名只用于显示：去掉路径、控制字符，长度封顶。 */
    private static String cleanName(String n) {
        if (n == null) {
            return "未命名";
        }
        String s = n.replace('\\', '/');
        int slash = s.lastIndexOf('/');
        if (slash >= 0) {
            s = s.substring(slash + 1);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length() && sb.length() < 40; i++) {
            char c = s.charAt(i);
            if (c >= 0x20 && c != '<' && c != '>' && c != '"') {
                sb.append(c);
            }
        }
        String out = sb.toString().trim();
        return out.length() == 0 ? "未命名" : out;
    }

    private static void checkImage(byte[] body) throws Exception {
        if (body == null || body.length < IMG_MIN_BYTES) {
            throw new Exception("图片太小（至少 1KB），可能没选到文件");
        }
        if (body.length > IMG_MAX_BYTES) {
            throw new Exception("图片超过 3MB，先压一下再传");
        }
        android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        android.graphics.BitmapFactory.decodeByteArray(body, 0, body.length, o);
        if (o.outWidth < 100 || o.outHeight < 100) {
            throw new Exception("不是能识别的图片（jpg/png）");
        }
    }

    /** 设备状态 JSON：页面据此渲染清单、缩略图和当前接管状态。 */
    String imgStateJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("ip", lanIp());
            o.put("port", ImageServer.PORT);
            int dither = currentDither();
            o.put("dither", ditherKey(dither));
            java.util.List<ImgItem> items = imgItems();
            JSONArray a = new JSONArray();
            for (int i = 0; i < items.size(); i++) {
                JSONObject it = new JSONObject();
                it.put("id", items.get(i).id);
                it.put("name", items.get(i).name);
                it.put("thumb", "/img/standby?id=" + items.get(i).id + "&v=" + imgVersion(imgRaw(items.get(i).id)));
                a.put(it);
            }
            o.put("standby", a);
            o.put("slots", liveSlotCount());
            o.put("shutdown", imgMeta(imgShutdownRaw(), shutdownSlot(), "/img/shutdown"));
            o.put("boot", imgMeta(imgBootRaw(), bootSlot(), "/img/boot"));
            JSONObject orig = new JSONObject();
            orig.put("backup", standbyBackupDone());
            orig.put("purged", cfg.standbyOriginalsPurged());
            orig.put("count", masterFiles().size());
            o.put("originals", orig);
            o.put("factory", new File(store.bootDir(), "factory.bin").isFile());
            o.put("free", store.imgDir().getUsableSpace());
        } catch (Exception e) {
            Log.w(TAG, "状态 JSON 组装失败: " + e);
        }
        return o.toString();
    }

    /** 缩略图地址带上文件长度+时间，页面缓存就不会拿着上一张图不放。 */
    private static String imgVersion(File f) {
        return f.isFile() ? (f.length() + "-" + f.lastModified()) : "0";
    }

    private static JSONObject imgMeta(File raw, File fallback, String thumbPath) throws Exception {
        JSONObject o = new JSONObject();
        File src = raw.isFile() ? raw : fallback;
        boolean set = src != null && src.isFile();
        o.put("set", set);
        o.put("bytes", set ? src.length() : 0);
        o.put("thumb", set ? thumbPath + "?v=" + imgVersion(src) : "");
        return o;
    }

    byte[] imgThumb(String kind, String id) {
        File src;
        String key;
        boolean slot = false;
        if ("standby".equals(kind)) {
            if (!idOk(id)) {
                return null;
            }
            src = imgRaw(id);
            key = "s-" + id;
        } else if ("shutdown".equals(kind)) {
            src = imgShutdownRaw();
            if (!src.isFile()) {
                src = shutdownSlot();
                slot = true;
            }
            key = "shutdown";
        } else if ("boot".equals(kind)) {
            src = imgBootRaw();
            if (!src.isFile()) {
                src = bootSlot();
                slot = true;
            }
            key = "boot";
        } else {
            return null;
        }
        if (src == null || !src.isFile()) {
            return null;
        }
        // 槽文件是面板横版（厂商出图时再转一次），缩略图要转回竖版才和原图预览同向；
        // 缓存名带上方向标记，改过旋转逻辑后旧缓存自动作废
        return thumbBytes(src, imgThumbFile(key + (slot ? "-r" : "")), slot);
    }

    /** 160px 缩略图，按源文件时间做缓存；失败返回 null 由页面显示占位。 */
    private byte[] thumbBytes(File src, File cache, boolean panelLandscape) {
        if (cache.isFile() && cache.length() > 0 && cache.lastModified() >= src.lastModified()) {
            byte[] hit = store.readBytes(cache);
            if (hit != null) {
                return hit;
            }
        }
        android.graphics.Bitmap small = null;
        try {
            android.graphics.BitmapFactory.Options bounds = new android.graphics.BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            android.graphics.BitmapFactory.decodeFile(src.getAbsolutePath(), bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return null;
            }
            int sample = 1;
            while (bounds.outWidth / sample > 480 || bounds.outHeight / sample > 480) {
                sample *= 2;
            }
            android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
            o.inSampleSize = sample;
            o.inPreferredConfig = android.graphics.Bitmap.Config.RGB_565;
            android.graphics.Bitmap big = android.graphics.BitmapFactory.decodeFile(src.getAbsolutePath(), o);
            if (big == null) {
                return null;
            }
            if (panelLandscape) {
                android.graphics.Matrix cw = new android.graphics.Matrix();
                cw.postRotate(90);
                android.graphics.Bitmap up = android.graphics.Bitmap.createBitmap(
                        big, 0, 0, big.getWidth(), big.getHeight(), cw, true);
                big.recycle();
                big = up;
            }
            float sc = Math.min(160f / big.getWidth(), 160f / big.getHeight());
            int tw = Math.max(1, Math.round(big.getWidth() * sc));
            int th = Math.max(1, Math.round(big.getHeight() * sc));
            small = android.graphics.Bitmap.createScaledBitmap(big, tw, th, true);
            android.graphics.Bitmap src2 = small == big ? null : big;
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            small.compress(android.graphics.Bitmap.CompressFormat.JPEG, 70, out);
            byte[] jpg = out.toByteArray();
            if (src2 != null) {
                src2.recycle();
            }
            store.write(cache, jpg);
            return jpg;
        } catch (Exception e) {
            Log.w(TAG, "缩略图生成失败 " + src.getName() + ": " + e);
            return null;
        } finally {
            if (small != null && !small.isRecycled()) {
                small.recycle();
            }
        }
    }

    void imgStandbyAdd(String name, byte[] body) throws Exception {
        checkImage(body);
        synchronized (imgLock) {
            java.util.List<ImgItem> items = imgItems();
            if (items.size() >= IMG_MAX_ITEMS) {
                throw new Exception("最多 " + IMG_MAX_ITEMS + " 张，先删几张再传");
            }
            int dither = currentDither();
            byte[] png = renderLandscape(body, dither);
            if (png == null) {
                throw new Exception("这张图解码/渲染失败");
            }
            String id = newId();
            File raw = imgRaw(id);
            store.write(raw, body);
            if (raw.length() != body.length) {
                raw.delete();
                throw new Exception("写盘失败（空间不足？）");
            }
            File out = imgRendered(id, dither);
            store.write(out, png);
            if (!out.isFile() || out.length() < 1024) {
                raw.delete();
                out.delete();
                throw new Exception("渲染图写盘失败");
            }
            ImgItem item = new ImgItem(id, cleanName(name));
            items.add(item);
            imgSaveIndex(items);
            try {
                localApply(items, dither);
            } catch (Exception e) {
                items.remove(item);
                imgSaveIndex(items);
                raw.delete();
                out.delete();
                imgThumbFile("s-" + id).delete();
                throw e;
            }
            Log.i(TAG, "本地熄屏图已加一张，共 " + items.size() + " 张");
        }
    }

    void imgStandbyDelete(String id) throws Exception {
        if (!idOk(id)) {
            throw new Exception("图片编号不对");
        }
        synchronized (imgLock) {
            java.util.List<ImgItem> items = imgItems();
            ImgItem hit = null;
            for (int i = 0; i < items.size(); i++) {
                if (items.get(i).id.equals(id)) {
                    hit = items.get(i);
                }
            }
            if (hit == null) {
                throw new Exception("清单里没有这张图");
            }
            items.remove(hit);
            imgSaveIndex(items);
            imgRaw(id).delete();
            imgThumbFile("s-" + id).delete();
            localApply(items, currentDither());
            Log.i(TAG, "本地熄屏图删一张，剩 " + items.size() + " 张");
        }
    }

    void imgStandbyClear() throws Exception {
        synchronized (imgLock) {
            clearLocalFiles();
            localRestoreSlots();
            Log.i(TAG, "本地熄屏图已全部清空，槽位回原图");
        }
    }

    void imgStandbyRerender() throws Exception {
        synchronized (imgLock) {
            java.util.List<ImgItem> items = imgItems();
            if (items.isEmpty()) {
                throw new Exception("本地还没有图");
            }
            localApply(items, currentDither());
            Log.i(TAG, "本地熄屏图已按当前抖动档重渲染 " + items.size() + " 张");
        }
    }

    void imgShutdownSet(byte[] body) throws Exception {
        checkImage(body);
        synchronized (imgLock) {
            int dither = currentDither();
            byte[] png = renderLandscape(body, dither);
            if (png == null) {
                throw new Exception("这张图解码/渲染失败");
            }
            File raw = imgShutdownRaw();
            store.write(raw, body);
            if (raw.length() != body.length) {
                raw.delete();
                throw new Exception("写盘失败（空间不足？）");
            }
            if (!installSlot(shutdownSlot(), png)) {
                raw.delete();
                throw new Exception("写关机图槽失败（目录权限？）");
            }
            dropThumb("shutdown");
            cfg.shutdownVer("local:" + ditherKey(dither) + "-" + body.length);
            Log.i(TAG, "本地关机图已写入 " + png.length + "B");
        }
    }

    void imgShutdownReset() throws Exception {
        synchronized (imgLock) {
            if (!resetShutdownImage()) {
                throw new Exception("关机图删不掉（目录权限？）");
            }
            imgShutdownRaw().delete();
            dropThumb("shutdown");
            // 记成本地版本：云端 ver 与它不等，交还管理后才会重新推云端那张
            cfg.shutdownVer("local:off");
        }
    }

    void imgBootSet(byte[] body) throws Exception {
        checkImage(body);
        synchronized (imgLock) {
            byte[] splash = buildBootSplash(body);
            if (splash == null) {
                throw new Exception("这张图解码失败");
            }
            if (!writeBootSplash(splash)) {
                throw new Exception("写开机图失败（需要 root 或裸区被锁）");
            }
            File raw = imgBootRaw();
            store.write(raw, body);
            dropThumb("boot");
            cfg.bootVer("local:" + body.length);
            Log.i(TAG, "本地开机图已写入裸区（重启生效）");
        }
    }

    void imgBootReset() throws Exception {
        synchronized (imgLock) {
            if (!new File(store.bootDir(), "factory.bin").isFile()) {
                throw new Exception("没有出厂备份，无法恢复（裸区保持现状）");
            }
            if (!restoreFactory()) {
                throw new Exception("恢复出厂开机图失败，稍后重试");
            }
            imgBootRaw().delete();
            bootSlot().delete();
            dropThumb("boot");
            cfg.bootVer("local:off");
        }
    }

    void imgOriginalsPurge() throws Exception {
        synchronized (imgLock) {
            if (!purgeStandbyMaster()) {
                throw new Exception("原图备份删不干净，稍后再试");
            }
            cfg.standbyOriginalsPurged(true);
            if (imgItems().isEmpty() && !clearStandbySlots("彻底清除原图")) {
                throw new Exception("槽位删不掉，稍后再试");
            }
            Log.i(TAG, "本地页彻底清除原图完成");
        }
    }

    void imgOriginalsRestore() throws Exception {
        synchronized (imgLock) {
            if (!standbyBackupDone()) {
                throw new Exception(cfg.standbyOriginalsPurged()
                        ? "原图已被彻底清除，没有可恢复的备份" : "还没有原图备份");
            }
            clearLocalFiles();
            if (!restoreStandbySlots()) {
                throw new Exception("重建原图槽失败，稍后重试");
            }
            Log.i(TAG, "已恢复原图并清空本地清单");
        }
    }

    /** 清空本地清单、原图与缓存（不动系统槽位）。 */
    private void clearLocalFiles() {
        java.util.List<ImgItem> items = imgItems();
        File[] raws = store.imgStandbyDir().listFiles();
        if (raws != null) {
            for (int i = 0; i < raws.length; i++) {
                raws[i].delete();
            }
        }
        File[] thumbs = store.imgThumbDir().listFiles();
        if (thumbs != null) {
            for (int i = 0; i < thumbs.length; i++) {
                if (thumbs[i].getName().startsWith("s-")) {
                    thumbs[i].delete();
                }
            }
        }
        File[] renders = store.imgRenderedDir().listFiles();
        if (renders != null) {
            for (int i = 0; i < renders.length; i++) {
                renders[i].delete();
            }
        }
        items.clear();
        imgSaveIndex(items);
    }

    /** 依次落盘：补渲染 -> 备份原图 -> 写槽 -> 清多余槽 -> 清过期渲染缓存。任一步失败整批不做完。 */
    private void localApply(java.util.List<ImgItem> items, int dither) throws Exception {
        if (items.isEmpty()) {
            localRestoreSlots(); // 里面已经排过一次同步，这里不再重复
            return;
        }
        for (int i = 0; i < items.size(); i++) {
            ImgItem it = items.get(i);
            File out = imgRendered(it.id, dither);
            if (out.isFile() && out.length() >= 1024) {
                continue;
            }
            byte[] png = renderLandscape(store.readBytes(imgRaw(it.id)), dither);
            if (png == null) {
                throw new Exception("第 " + (i + 1) + " 张渲染失败");
            }
            store.write(out, png);
            if (!out.isFile() || out.length() < 1024) {
                throw new Exception("第 " + (i + 1) + " 张渲染图写盘失败");
            }
        }
        if (!ensureStandbyBackup(false)) {
            throw new Exception("原熄屏图备份失败，未覆盖系统槽");
        }
        int slots = Math.max(items.size(), STANDBY_MIN_SLOTS);
        for (int i = 0; i < slots; i++) {
            ImgItem it = items.get(i % items.size());
            byte[] data = store.readBytes(imgRendered(it.id, dither));
            if (data == null) {
                throw new Exception("渲染图读不出来");
            }
            File slot = new File(SYS_STANDBY_DIR, String.format(STANDBY_NAME, i + 1));
            if (!installSlot(slot, data)) {
                throw new Exception("写槽 " + slot.getName() + " 失败");
            }
        }
        int extra = 0;
        File[] cur = SYS_STANDBY_DIR.listFiles();
        if (cur != null) {
            for (int i = 0; i < cur.length; i++) {
                if (standbyIndex(cur[i].getName()) > slots && cur[i].delete()) {
                    extra++;
                }
            }
        }
        pruneRenders(items, dither);
        cfg.standbyVer("local:" + localVer(items, dither));
        Log.i(TAG, "本地熄屏图写入 " + items.size() + " 张 -> " + slots + " 个槽（清多余 " + extra
                + "），档=" + ditherKey(dither));
        pollSoon(); // 屏脚"本机管理 N 张"当场跟着新一轮 poll 更新，不等 5 分钟
    }

    /** 清单空了：有原图主池就按主池重建，没有就清槽露出厂商内置图。 */
    private void localRestoreSlots() throws Exception {
        boolean ok = standbyBackupDone()
                ? restoreStandbySlots()
                : clearStandbySlots("本地熄屏图已清空");
        if (!ok) {
            throw new Exception("恢复原熄屏图失败（槽位删不掉？）");
        }
        pruneRenders(new java.util.ArrayList<ImgItem>(), currentDither());
        pollSoon();
    }

    /** 渲染缓存按"当前清单 + 当前档"保留，其余（删掉的图、换过的档）一律清掉，别占空间。 */
    private void pruneRenders(java.util.List<ImgItem> items, int dither) {
        java.util.HashSet<String> keep = new java.util.HashSet<String>();
        for (int i = 0; i < items.size(); i++) {
            keep.add(items.get(i).id + "-" + ditherKey(dither) + ".png");
        }
        File[] fs = store.imgRenderedDir().listFiles();
        if (fs == null) {
            return;
        }
        for (int i = 0; i < fs.length; i++) {
            if (!keep.contains(fs[i].getName())) {
                fs[i].delete();
            }
        }
    }

    private static String localVer(java.util.List<ImgItem> items, int dither) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < items.size(); i++) {
            sb.append(items.get(i).id).append(',');
        }
        return ditherKey(dither) + "-" + Integer.toHexString(sb.toString().hashCode());
    }

    private static byte[] readAll(Process p) throws Exception {
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[1024];
        int n;
        while ((n = p.getInputStream().read(buf)) > 0) {
            bos.write(buf, 0, n);
        }
        return bos.toByteArray();
    }

    /**
     * 跑一条 root 命令（su -c），返回退出码；-1=连 su 都起不来。
     * 必须带看门狗：KingRoot 的授权弹窗没人点、或 dd 卡在内核时，readAll 会永久阻塞，
     * 那条同步线程就再也回不来（同名任务被 startOnce 挡住，写裸区的线程也永远不会退出）。
     * destroy() 会让阻塞中的流读到 EOF，从而把整条链路解开。
     */
    private int suRun(String cmd, java.io.ByteArrayOutputStream out) {
        Process p = null;
        try {
            p = new ProcessBuilder("su", "-c", cmd).redirectErrorStream(true).start();
            final Process target = p;
            final String label = cmd;
            Thread watchdog = new Thread(new Runnable() {
                public void run() {
                    try {
                        Thread.sleep(SU_WAIT_MS);
                        target.destroy();
                        Log.w(TAG, "root 命令超时已强杀: " + label);
                    } catch (Exception ignored) {
                    }
                }
            }, "su-watch");
            watchdog.setDaemon(true);
            watchdog.start();
            out.write(readAll(target));
            int code = target.waitFor();
            watchdog.interrupt();
            return code;
        } catch (Exception e) {
            if (p != null) {
                p.destroy();
            }
            try {
                out.write(("" + e).getBytes("UTF-8"));
            } catch (Exception ignored) {
            }
            return -1;
        }
    }

    /**
     * 竖版设计图 -> 厂商横存格式：1448x1072、白底、逆时针 90°、16 级灰 RGB_565 PNG。
     * 关机图和熄屏 standby 槽共用这套存法（与厂商 standby-1.png 逐像素同向，实测过）。
     * 抖动必须在**旋转之后**做：误差扩散的邻居是"屏上相邻的像素"，旋转前扩散等于往错的方向漏。
     * dither=OFF 只是不做误差扩散、仍归到最近的 16 级，与单向历页同一档语义。
     * 回读落盘文件实测有 40 个不同值（16 级 ±3）：RGB_565 三通道步长不同，存不下精确的
     * k*17。误差 3/255 肉眼不可见，厂商 loader 本来还要再量化一次，不值得为它换
     * ARGB_8888 多吃 3MB 内存（这台 1GB 的老机器上是真风险）。
     */
    private static byte[] renderLandscape(byte[] data, int dither) {
        android.graphics.BitmapFactory.Options bounds = new android.graphics.BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null;
        }
        int sample = 1;
        while (bounds.outWidth / sample > 2144 || bounds.outHeight / sample > 2896) {
            sample *= 2; // 手机大图先降采样，4G 内存的老机器一次解码原图就危险了
        }
        android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
        o.inSampleSize = sample;
        o.inPreferredConfig = android.graphics.Bitmap.Config.RGB_565;
        android.graphics.Bitmap src = android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, o);
        if (src == null) {
            return null;
        }
        float sc = Math.min(1072f / src.getWidth(), 1448f / src.getHeight());
        android.graphics.Matrix fit = new android.graphics.Matrix();
        fit.setScale(sc, sc);
        fit.postTranslate((1072f - src.getWidth() * sc) / 2f, (1448f - src.getHeight() * sc) / 2f);
        // 竖屏点 (px,py) -> 文件点 (py, 1072-px)：与厂商 shutdown.png / standby-1.png 同向
        android.graphics.Matrix rot = new android.graphics.Matrix();
        rot.setValues(new float[]{0, 1, 0, -1, 0, 1072, 0, 0, 1});
        android.graphics.Matrix total = new android.graphics.Matrix();
        total.setConcat(rot, fit);
        android.graphics.Bitmap out = android.graphics.Bitmap.createBitmap(LAND_W, LAND_H, android.graphics.Bitmap.Config.RGB_565);
        android.graphics.Canvas cs = new android.graphics.Canvas(out);
        cs.drawColor(android.graphics.Color.WHITE);
        // 不开 FILTER_BITMAP_FLAG 时缩放是最近邻，照片降采样会起锯齿；抖动前先把这一步做对
        android.graphics.Paint scalePaint = new android.graphics.Paint();
        scalePaint.setFilterBitmap(true);
        cs.drawBitmap(src, total, scalePaint);
        src.recycle();
        // 1448x1072 的 ARGB 数组约 6.2MB，老机器上要和 PNG 缓冲错峰占用：用完立刻释放引用
        int[] px = null;
        try {
            px = new int[LAND_W * LAND_H];
            out.getPixels(px, 0, LAND_W, 0, 0, LAND_W, LAND_H);
            Dither.apply(px, LAND_W, LAND_H, dither);
            out.setPixels(px, 0, LAND_W, 0, 0, LAND_W, LAND_H);
        } catch (Throwable t) {
            // 抖动这步炸了（多半是内存）就退回未抖动的图：宁可灰阶不准，也不能整批推不上去
            Log.w(TAG, "熄屏图抖动失败，按原样上屏: " + t);
        }
        px = null;
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        out.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bos);
        out.recycle();
        return bos.toByteArray();
    }

    /**
     * 拼厂商开机 BMP 的逐字节格式：1448x1072、8bpp、255 项调色板（0..253 恒等、254=纯白）、
     * bottom-up、行无填充、pixOff=1074、2835ppm。与 tools/bootlogo 的自测同一口径。
     */
    private static byte[] buildSplashBmp(android.graphics.Bitmap img) {
        final int W = 1448, H = 1072, PIX = 1074, SIZE = 1553330;
        byte[] b = new byte[SIZE];
        b[0] = 'B';
        b[1] = 'M';
        le32(b, 2, SIZE);
        le32(b, 10, PIX);
        le32(b, 14, 40);
        le32(b, 18, W);
        le32(b, 22, H);
        b[26] = 1; // planes=1
        b[28] = 8; // bpp=8
        le32(b, 34, W * H);
        le32(b, 38, 2835);
        le32(b, 42, 2835);
        le32(b, 46, 255);
        le32(b, 50, 255);
        for (int i = 0; i < 255; i++) {
            int v = i == 254 ? 255 : i;
            int o = 54 + i * 4;
            b[o] = (byte) v;
            b[o + 1] = (byte) v;
            b[o + 2] = (byte) v;
        }
        int[] argb = new int[W * H];
        img.getPixels(argb, 0, W, 0, 0, W, H);
        for (int y = 0; y < H; y++) {
            int row = PIX + (H - 1 - y) * W; // bottom-up
            int srcOff = y * W;
            for (int x = 0; x < W; x++) {
                int c = argb[srcOff + x];
                int v = (77 * ((c >> 16) & 255) + 150 * ((c >> 8) & 255) + 29 * (c & 255)) >> 8;
                b[row + x] = (byte) (v > 254 ? 254 : v);
            }
        }
        return b;
    }

    private static void le32(byte[] a, int o, int v) {
        a[o] = (byte) v;
        a[o + 1] = (byte) (v >> 8);
        a[o + 2] = (byte) (v >> 16);
        a[o + 3] = (byte) (v >> 24);
    }

    /** #44 前置探测：KingRoot 的 su 能否被应用唤起。只跑一条 id、结果进 logcat，不动任何系统区。 */
    private void probeSu() {
        new Thread(new Runnable() {
            public void run() {
                try {
                    Process p = new ProcessBuilder("su", "-c", "id").redirectErrorStream(true).start();
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[512];
                    int n = p.getInputStream().read(buf);
                    if (n > 0) {
                        bos.write(buf, 0, n);
                    }
                    int code = p.waitFor();
                    Log.i(TAG, "su 探针 exit=" + code + " out=" + bos.toString("UTF-8").trim());
                } catch (Exception e) {
                    Log.i(TAG, "su 探针：应用调不动 su — " + e);
                }
            }
        }, "su-probe").start();
    }

    private void onFetchFail(boolean fromUser) {
        Log.w(TAG, "同步失败，继续用本地快照");
        if (board.screen() == null) {
            board.showStatusLine("同步失败：接口不通\n" + cfg.url() + "\n先用时钟兜底", System.currentTimeMillis());
        }
    }

    private void onFetchOk(String localBody, String cloudBody, boolean fromUser) {
        JSONObject localJson = screenOf(localBody);
        JSONObject cloud = screenOf(cloudBody);
        JSONObject s;
        String chosenBody;
        if (cloud != null) {
            s = mergeCloud(localJson, cloud);
            chosenBody = s.toString();
            if (localJson == null) {
                Log.i(TAG, "本机不可达，先用云端只读内容顶住");
            }
        } else if (localJson != null) {
            s = localJson;
            chosenBody = localBody;
        } else {
            Log.w(TAG, "本机与云端的 JSON 都不可用");
            return;
        }
        readPolicy(localJson != null ? localJson : s);
        // 同步线程只落地内容；设备文件里只有单向历缓存这一条，其余图片实况都在本地页处理。
        if (localJson != null) {
            store.writeText(store.screenFile(), chosenBody);
            prefetchCard(localJson);
            syncCalCache(localJson);
        } else {
            // 云端可达、本机快照读不出来时：单向历照常按云端 days/vers 补缓存，
            // 因为 /card.jpg 本身就在云端，不碰任何设备文件。
            adoptCloudCalendar(s);
        }
        String hash = s.optString("contentHash");
        String old = cfg.contentHash();
        String day = s.optString("dayKey");
        boolean newDay = day.length() > 0 && !day.equals(cfg.dayKey());
        long now = System.currentTimeMillis();
        cfg.contentHash(hash);
        cfg.dayKey(day);
        local.rollTo(day);
        if (hash.equals(old) && !fromUser && !newDay) {
            return; // 后端算过，内容一模一样：一次屏都不刷
        }
        int changed = board.apply(s, now);
        if (changed > 0 || newDay) {
            partials++;
            boolean full = newDay || isFullHour(now) || partials >= FULL_AFTER_PARTIALS;
            if (full) {
                board.repaintAll(now);
                partials = 0;
            }
            cfg.partials(partials);
        }
        Log.i(TAG, "同步完成来源=" + (cloud != null ? "cloud" : "local")
                + " hash=" + hash + " 脏带=" + changed + (newDay ? " 换日" : ""));
    }

    /**
     * 整刷时机只在"这一小时还没整刷过"时成立。
     * 原来是电平判断：只要落在 6/12/18 点这一小时内，每次同步都算命中，
     * 于是整点连刷五六次，墨水屏最吃不起这个。
     */
    /**
     * 点新闻行看原文。这台机上的浏览器是厂商阉割过的，打不开就在日志里留一句，
     * 不弹 toast —— 屏幕是常驻展示用的，弹个系统提示会把版面弄脏。
     */
    private void openUrl(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            i.setData(android.net.Uri.parse(url));
            startActivity(i);
        } catch (Exception e) {
            Log.w(TAG, "打不开原文 " + url + ": " + e);
        }
    }

    private boolean isFullHour(long now) {
        long hour = now / 3600000L;
        if (hour == lastFullHour) {
            return false;
        }
        java.util.Calendar c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("GMT+08:00"));
        c.setTimeInMillis(now);
        int h = c.get(java.util.Calendar.HOUR_OF_DAY);
        for (int i = 0; i < fullAt.length; i++) {
            if (fullAt[i] == h) {
                lastFullHour = hour;
                return true;
            }
        }
        return false;
    }

    // ---------------------------------------------------------------- 闹钟
    private void scheduleAlarm() {
        TickReceiver.armTick(this);
    }
}
