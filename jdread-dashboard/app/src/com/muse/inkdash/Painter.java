package com.muse.inkdash;

import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.text.TextPaint;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Calendar;
import java.util.TimeZone;

/**
 * 与 worker/src/layout.js 的 rect 一一对应的原生绘制器。
 * 几何与字号全部照抄配置页里那版已签收的 mock（#screen 也是 1072x1448，CSS px 与设备 px 一比一），
 * 因为预览所见即屏幕所得才是"不留白"的保证。服务端只发数据与几何，这里不做业务判断。
 */
public final class Painter {
    public static final int W = 1072;
    public static final int H = 1448;
    private static final int INK = Color.rgb(17, 17, 17); // mock --ink:#111
    private static final int PAPER = Color.WHITE;         // mock --pap:#fff
    private static final int MID = Color.rgb(70, 70, 70);
    private static final int FAINT = Color.rgb(120, 120, 120);
    private static final int PAD = 20;                    // mock .b{padding:8px 20px}
    private static final int SECTION_H = 30;              // mock .sect 黑底栏高
    public static final int HEAD_H = SECTION_H + 6;      // 带标题栏 + 与内容的间隙；点标题栏翻页的热区按它算
    private static final int RULE = 3;                    // mock .b{border-bottom:3px}
    public static final int BT_W = 150;                   // mock .hdr .bt2 固定 150 宽
    private static final int HD_GAP = 20;                 // mock .hd{gap:20px}
    private static final int CLK = 96;                    // mock .clk 字号
    // 方正黑体"墨迹顶到基线"占字号的比例（≈字帽高）。头部四组靠它把首行墨顶落到同一条线上。
    private static final float CAP = 0.72f;
    private static final int BT_CELLS = 6;                // mock .bat .g 六个方块
    public static final int QR_COL_W = 210;               // 中带二维码列固定宽，模块才铺得开
    private static final int MID_GAP = 12;
    private static final int SEAL = 44;                   // 白文印方框边长
    private static final int HABIT_ROW_H = 38;
    private LocalState local;

    /** 设备本地状态只读不写：写由 BoardView 的手势处理负责，这里只负责把它画出来。 */
    public void setLocal(LocalState l) {
        local = l;
    }

    private final TextPaint body = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final Paint fill = new Paint();
    private final Paint line = new Paint();
    private int battery = -1;
    private boolean charging;
    private int tempC = -1;

    public Painter() {
        body.setColor(INK);
        // mock 通篇 font-weight:700。方正黑体只有 Regular 一个字重，
        // 不加 faux bold 就还原不出签收稿那种粗、清晰的样子。
        body.setFakeBoldText(true);
        // Roboto 的 CJK 回退在这台 ROM 上会掉字（"陆" 直接出豆腐），
        // 方正黑体是厂商系统 UI 自己用的那套，GB18030 全覆盖。
        Typeface cn = null;
        try {
            cn = Typeface.createFromFile("/system/fonts/FZHei-B01.ttf");
        } catch (Exception e) {
            cn = null;
        }
        body.setTypeface(cn != null ? cn : Typeface.SANS_SERIF);
        fill.setStyle(Paint.Style.FILL);
        line.setStyle(Paint.Style.STROKE);
        line.setAntiAlias(true);
    }

    /** 电量只有设备端读得到（BatteryManager），服务端不参与，画进 header 右侧。tempC 传 -1 表示拿不到。 */
    public void setBattery(int percent, boolean plugged, int tempC) {
        battery = percent;
        charging = plugged;
        this.tempC = tempC;
    }

    // 服务端 rect 是 [x, y, w, h]，不是 LTRB —— 直接当四角传会算出 bottom<top 的空带
    public static Rect rectOf(JSONObject band) {        JSONArray r = band.optJSONArray("rect");
        if (r == null || r.length() < 4) {
            return new Rect(0, 0, W, 100);
        }
        int x = r.optInt(0), y = r.optInt(1);
        return new Rect(x, y, x + r.optInt(2), y + r.optInt(3));
    }

    /** 电量块的矩形：设备端电量变了只重画这一小块，别把整条 header 弄脏。 */
    public static Rect batteryRect(Rect header) {
        return new Rect(header.right - PAD - BT_W, header.top, header.right, header.bottom);
    }

    public void draw(Canvas c, JSONObject band, JSONObject screen, long nowMs) {
        Rect r = rectOf(band);
        fill.setColor(PAPER);
        c.drawRect(r.left, r.top, r.right, r.bottom, fill);
        String type = band.optString("type");
        try {
            if ("header".equals(type)) {
                header(c, band, screen, r, nowMs);
            } else if ("flapboard".equals(type)) {
                flapboard(c, band, r);
            } else if ("newslist".equals(type)) {
                news(c, band, r);
            } else if ("poem".equals(type)) {
                poem(c, band, screen, r);
            } else if ("mid".equals(type)) {
                mid(c, band, screen, r);
            } else if ("lights".equals(type)) {
                lights(c, band, r);
            } else if ("status".equals(type)) {
                status(c, band, screen, r, nowMs);
            } else {
                section(c, "未知区块 " + type, "", r);
            }
        } catch (Exception e) {
            // 异常前的最后一次样式设置可能是 PAPER 色/细体（section、反白块都改过），不重置就会把
            // "绘制失败"以纸色画进黑底或继承错字重
            bold(true);
            body.setColor(INK);
            body.setTextSize(28);
            c.drawText("绘制失败: " + e, r.left + PAD, r.top + 40, body);
        }
        // mock 每条带 .b{border-bottom:3px solid var(--ink)}；用矩形填充而不是描边，
        // 描边会被抗锯齿糊成灰线 —— 这就是"框线几乎看不清"的真正原因。
        ruleH(c, r.left, r.right, r.bottom - RULE, RULE);
    }

    // ---------------------------------------------------------------- 墨线与底色
    private void ruleH(Canvas c, int l, int r, int top, int th) {
        fill.setColor(INK);
        c.drawRect(l, top, r, top + th, fill);
    }

    private void ruleV(Canvas c, float l, float t, float b, float th) {
        fill.setColor(INK);
        c.drawRect(l, t, l + th, b, fill);
    }

    /** mock 的虚线（border-bottom:1px dotted）：非抗锯齿短段，才会在墨水屏上断得干净。 */
    private void dashH(Canvas c, int l, int r, int y) {
        fill.setColor(FAINT);
        for (int x = l; x < r; x += 6) {
            c.drawRect(x, y, Math.min(x + 3, r), y + 2, fill);
        }
    }

    /**
     * mock 的 letter-spacing：API 19 没有 setLetterSpacing，只能逐字画。
     * 返回不含尾部字距的真实宽度。
     */
    private float drawTracked(Canvas c, String s, float x, float y, int track) {
        float cx = x;
        for (int i = 0; i < s.length(); i++) {
            String ch = s.substring(i, i + 1);
            c.drawText(ch, cx, y, body);
            cx += body.measureText(ch) + track;
        }
        return cx - x - track;
    }

    private float trackedWidth(String s, int track) {
        if (s.length() == 0) {
            return 0;
        }
        return body.measureText(s) + track * (s.length() - 1);
    }

    private void bold(boolean on) {
        body.setFakeBoldText(on);
    }

    /** 一列竖排能放几个字：vertical-rl 的行进方向是往下，超出高度就换列。 */
    private static int vCharsPerCol(int h, int size, int track) {
        return Math.max(1, h / (size + track));
    }

    /** 竖排占宽 = 列数 * 列距；列距是 line-height*size（CSS 在竖排里控制横向推进）。 */
    private static float vWidth(String s, int size, int track, int h, float lineH) {
        int cols = (s.length() + vCharsPerCol(h, size, track) - 1) / vCharsPerCol(h, size, track);
        return cols * size * lineH;
    }

    /** mock 的 writing-mode:vertical-rl：字往下堆，一列装不下就往左开新列。返回占用宽度。 */
    private float drawVertical(Canvas c, String s, float right, float top, float bottom, int size,
            int track, float lineH) {
        body.setTextSize(size);
        int per = vCharsPerCol((int) (bottom - top), size, track);
        float colAdvance = size * lineH;
        float colRight = right;
        int i = 0;
        while (i < s.length()) {
            float colX = colRight - size;
            float y = top + size;
            int n = Math.min(per, s.length() - i);
            for (int k = 0; k < n; k++) {
                String ch = s.substring(i + k, i + k + 1);
                float w = body.measureText(ch);
                c.drawText(ch, colX + (size - w) / 2f, y, body);
                y += size + track;
            }
            colRight -= colAdvance;
            i += n;
        }
        return right - colRight;
    }

    // ---------------------------------------------------------------- 区块标题（黑底栏）
    private void section(Canvas c, String title, String sub, Rect r) {
        fill.setColor(INK);
        c.drawRect(r.left, r.top, r.right, r.top + SECTION_H, fill);
        body.setColor(PAPER);
        bold(true);
        body.setTextSize(20);
        float titleW = trackedWidth(title, 3);
        if (sub != null && sub.length() > 0) {
            body.setTextSize(17);
            bold(false);
            body.setColor(Color.rgb(205, 205, 205)); // mock .sect em{opacity:.85}
            float max = r.width() - 22 - titleW - 16;
            sub = ellipsize(body, sub, Math.max(60, max));
            float w = body.measureText(sub);
            c.drawText(sub, r.right - 11 - w, r.top + 23, body);
            body.setColor(PAPER);
            bold(true);
            body.setTextSize(20);
        }
        drawTracked(c, title, r.left + 11, r.top + 22, 3);
        body.setColor(INK);
    }

    // ---------------------------------------------------------------- header
    /** 照 mock 的 .hd：时钟 96/描边加粗，日期左对齐三行 18/18/26 带 3px 左边线，
     * 天气横排"超大符号 + 52 气温 + 两行 18-20 文字"，电量三行 30/方块/16。 */
    private void header(Canvas c, JSONObject band, JSONObject screen, Rect r, long nowMs) {
        // 四组信息以前各拿 cy 加自己的偏移，屏上就是四条不同的底线（日期小字 81、电量状态 84、
        // 天气小字 90、时钟 93）—— 这就是"横向不整齐"的来源。
        // 现在只剩一格：首行墨顶统一贴 ht，末行基线统一贴 hb。格子高度取时钟的墨迹高
        // （数字没有下伸部，基线落在 hb 时它的墨迹刚好铺满 ht..hb），多余的高度均分到上下留白。
        int top = r.top + 8;
        int bot = r.bottom - 6 - RULE;
        float ht = top + Math.max(0, (bot - top - CLK * CAP) / 2f);
        float hb = ht + CLK * CAP;
        Calendar cal = cn(nowMs);
        String hh = two(cal.get(Calendar.HOUR_OF_DAY)) + ":" + two(cal.get(Calendar.MINUTE));

        // 从右往左排：电量定宽 150；日期实测三行取大者、放不下才封顶 55% 让位；天气吃剩下的。
        int right = r.right - PAD;
        bold(true);
        body.setColor(INK);
        battery(c, right - BT_W, ht, right, hb);
        int wxR = right - BT_W - HD_GAP;

        body.setTextSize(CLK);
        float clkW = body.measureText(hh);
        float dtL = r.left + PAD + clkW + HD_GAP;
        float avail = wxR - dtL - HD_GAP;

        JSONObject wx = band.optJSONObject("wx");
        String temp = wxTemp(wx);
        String d1 = band.optString("weekday", "");
        StringBuilder d2 = new StringBuilder();
        dot(d2, band.optString("lunar"));
        dot(d2, band.optString("jieqi"));
        dot(d2, band.optString("festival"));
        String d3 = band.optString("date", "");
        String w1 = wxPlaceLine(wx, band.optString("place", ""));
        String w2 = wxAirLine(wx);

        body.setTextSize(18);
        float dtSubW = Math.max(body.measureText(d1), body.measureText(d2.toString()));
        bold(true);
        body.setTextSize(26);
        float dtMax = Math.min(Math.max(body.measureText(d3), dtSubW), avail * 0.55f);
        float dtEnd = dtL + dtMax;
        float btL = right - batteryInkW();   // 电量块三行都右对齐，最宽那行才是它的墨迹左边缘

        // 天气横排：图标 → 气温 → 两行左对齐文字，四样东西底边全贴 hb（=时钟基线）。
        // 图标盒子 = 时钟那一格的墨迹高（hb-ht≈69），所以图标和左侧时间等高、整组最醒目。
        // 居中按"墨迹"而不是"盒子"算：云的墨迹只有盒子的 2/3，按盒子居中会看着偏右。
        // 放不下时只让文字让步（20→18 → 截断），图标不缩——它的高度是按时钟钉死的。
        float tempS = 52f;
        float iconS = hb - ht;
        int wxKind = wxKind(wx == null ? "" : wx.optString("text", ""));
        float iconW = wxKind < 0 ? 0 : wxIconW(wxKind, iconS);
        float iconAdv = wxKind < 0 ? 0 : iconW + 10;
        int wxText = 20;
        float tempW = 0;
        float textW = 0;
        for (int tryNo = 0; tryNo < 2; tryNo++) {
            bold(true);
            body.setColor(INK);
            body.setTextSize(tempS);
            tempW = body.measureText(temp);
            body.setTextSize(wxText);
            bold(false);
            body.setColor(MID);
            textW = Math.max(body.measureText(w1), body.measureText(w2));
            if (iconAdv + tempW + 12 + textW <= btL - dtEnd || wxText == 18) {
                break;
            }
            wxText = 18;
        }
        float groupW = Math.min(iconAdv + tempW + 12 + textW, btL - dtEnd);
        float wxL = dtEnd + (btL - dtEnd - groupW) / 2f;
        bold(true);
        body.setColor(INK);
        body.setTextSize(tempS);
        float wxTx = wxL + iconAdv + tempW + 12;
        float wxTextMax = Math.max(60f, wxL + groupW - wxTx);
        wxIcon(c, wxKind, wxL, hb - iconS, iconS);
        c.drawText(temp, wxL + iconAdv, hb, body);
        body.setTextSize(wxText);
        bold(false);
        body.setColor(MID);
        c.drawText(ellipsize(body, w1, wxTextMax), wxTx, hb - 26, body);
        c.drawText(ellipsize(body, w2, wxTextMax), wxTx, hb, body);
        bold(true);
        body.setColor(INK);

        // 时钟（mock .clk 96px / 700；右侧图标和 52℃ 立起来后 700 显细，4.4 没有
        // 更粗的字重，只能 FILL_AND_STROKE 描边 faux bold 再压粗一号）
        body.setTextSize(CLK);
        body.setStyle(Paint.Style.FILL_AND_STROKE);
        body.setStrokeWidth(4);
        c.drawText(hh, r.left + PAD, hb, body);
        body.setStyle(Paint.Style.FILL);
        body.setStrokeWidth(0);

        // 日期左对齐三行 + 左边 3px 竖线：星期 / 农历·节气（或节日）/ 日期。
        // 字号字重沿用原两档（副行 18、主行 26），只是把一条长副行折成两条短行——
        // 长副行正是横挤天气的元凶，拆短后天气区宽出 ~60px。
        ruleV(c, (int) (dtL - 14), (int) ht, (int) (hb + 4), 3);
        float db1 = ht + 18 * CAP;
        float db2 = (db1 + (hb - 26 * CAP) + 18 * CAP) / 2f;
        body.setTextSize(18);
        bold(false);
        body.setColor(MID);
        c.drawText(ellipsize(body, d1, dtMax), dtL, db1, body);
        c.drawText(ellipsize(body, d2.toString(), dtMax), dtL, db2, body);
        bold(true);
        body.setColor(INK);
        body.setTextSize(26);
        c.drawText(ellipsize(body, d3, dtMax), dtL, hb, body);
    }

    /** 把当前字号的那一行摆到"墨迹顶 = ht"上：基线 = 墨迹顶 + 字帽高。 */
    private float inkTop(float ht, Paint p) {
        return ht + p.getTextSize() * CAP;
    }

    /**
     * mock .bat 三行：30px 百分比 / 方块 / 16px"USB 供电 · 电池 N℃"。
     * 原来那个带正极凸块的电池外框整个删掉——mock 里根本没有它，
     * 而且凸块宽度一算错就变成"电池图标旁多一根黑线"。
     * 三行也要落在 header 那一格里：百分比墨顶贴 ht、状态行基线贴 hb，方块夹在中间。
     */
    private void battery(Canvas c, int l, float ht, int right, float hb) {
        String pct = battery < 0 ? "--%" : battery + "%";
        body.setTextSize(30);
        c.drawText(pct, right - body.measureText(pct), inkTop(ht, body), body);

        // mock 的 95% 是五格实心（▮▮▮▮▮▯），所以按格截断，别让 95% 显示成满格
        // mock 的 95% 是五格实心，按格截断；0% 就真空着，max(1) 只给"有电但不足一格"兜底，
        // 免得 0% 也亮一格
        int filled = battery <= 0 ? 0
                : Math.max(1, Math.min(BT_CELLS, battery * BT_CELLS / 100));
        float bw = 11, bg = 2;
        float bx = right - (BT_CELLS * bw + (BT_CELLS - 1) * bg);
        float cellT = ht + 30 * CAP + 2;      // 让开百分比
        float cellB = hb - 16 * CAP - 1;      // 让开状态行的墨迹顶
        float bh = Math.min(20, Math.max(8, cellB - cellT));
        float by = cellT + (cellB - cellT - bh) / 2f;
        fill.setColor(INK);
        line.setColor(INK);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        for (int i = 0; i < BT_CELLS; i++) {
            float x0 = bx + i * (bw + bg);
            if (i < filled) {
                c.drawRect(x0, by, x0 + bw, by + bh, fill);
            } else {
                c.drawRect(x0 + 1, by + 1, x0 + bw - 1, by + bh - 1, line);
            }
        }
        line.setAntiAlias(true);

        body.setTextSize(16);
        bold(false);
        body.setColor(MID);
        String st = batteryStatus();
        c.drawText(st, right - body.measureText(st), hb, body);
        bold(true);
        body.setColor(INK);
    }

    /**
     * 电量块三行都往右贴边，最宽那一行才是它真正的墨迹左边缘（150 那个定宽只是格子）。
     * 天气组要"两边留白相等"，量的是这条边，不是格子边——按格子居中会看着偏左。
     * 方块那行 = 6 格 *11 + 5 个 2px 缝，与 battery() 里的 bw/bg 同口径。
     */
    private float batteryInkW() {
        bold(true);
        body.setTextSize(30);
        float w = Math.max(body.measureText(battery < 0 ? "--%" : battery + "%"),
                BT_CELLS * 11 + (BT_CELLS - 1) * 2);
        bold(false);
        body.setTextSize(16);
        w = Math.max(w, body.measureText(batteryStatus()));
        bold(true);
        body.setColor(INK);
        return w;
    }

    /** 第三行只写拿得到实测依据的东西：温度来自 BatteryManager.EXTRA_TEMPERATURE，拿不到就不编。 */
    private String batteryStatus() {
        StringBuilder sb = new StringBuilder();
        dot(sb, charging ? "USB 供电" : (battery >= 0 && battery <= 20 ? "低电量" : "电池供电"));
        if (tempC >= 0) {
            dot(sb, "电池 " + tempC + "℃");
        }
        return sb.toString();
    }

    private static String wxTemp(JSONObject wx) {
        if (wx == null || wx.isNull("temp")) {
            return "--℃";
        }
        double t = wx.optDouble("temp", 0);
        return (t == Math.rint(t) ? String.valueOf((int) t) : String.valueOf(t)) + "℃";
    }

    /** 天气文字第 1 行：城市 · 现象。 */
    private static String wxPlaceLine(JSONObject wx, String place) {
        StringBuilder sb = new StringBuilder();
        dot(sb, place);
        if (wx != null) {
            dot(sb, wx.optString("text", ""));
        }
        return sb.toString();
    }

    /** 天气文字第 2 行：湿度 · 空气指数。AQI 三个字母换成"空气指数"，和国内 App 口径一致。 */
    private static String wxAirLine(JSONObject wx) {
        if (wx == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        if (!wx.isNull("humidity")) {
            dot(sb, "湿 " + wx.optInt("humidity") + "%");
        }
        if (!wx.isNull("aqi")) {
            dot(sb, "空气指数" + wx.optInt("aqi") + wx.optString("aqiText", ""));
        }
        if (wx.optBoolean("stale")) {
            dot(sb, "旧值");
        }
        return sb.toString();
    }

    /** 天气符号的形态。4.4 系统字体没有 emoji，只能自己画；"阴转毛毛雨"含"雨"就画云+雨点。 */
    private static final int WX_THUNDER = 0, WX_DOTS = 1, WX_RAIN = 2, WX_FOG = 3, WX_SUN = 4, WX_CLOUD = 5;

    private static int wxKind(String text) {
        if (text == null || text.length() == 0) {
            return -1;
        }
        if (text.contains("雷")) {
            return WX_THUNDER;
        }
        if (text.contains("雪") || text.contains("毛毛") || text.contains("小")) {
            return WX_DOTS;
        }
        if (text.contains("雨")) {
            return WX_RAIN;
        }
        if (text.contains("雾") || text.contains("霾") || text.contains("尘") || text.contains("沙")) {
            return WX_FOG;
        }
        if (text.contains("晴")) {
            return WX_SUN;
        }
        return WX_CLOUD; // 多云 / 阴：一律画云，云本身就是"没太阳露脸"的意思
    }

    /**
     * 该形态真正画出来的墨迹宽（盒子高固定为 s）。布局按它算留白，不能拿盒子宽当占位：
     * 云的墨迹宽只有盒子高的 2/3 左右，按盒子居中就等于把整组往右推一截。
     * 系数来自 cloudShape 的画法式子：墨迹宽 0.648e、高 0.522e（圆心上方 0.342e、下方 0.18e）。
     */
    private static float wxIconW(int kind, float s) {
        switch (kind) {
            case WX_THUNDER: return Math.max(0.583f * s / 0.968f, 6f);
            case WX_DOTS: {
                float e = (s - 5f) / 0.808f;
                return Math.max(0.583f * e, 0.44f * e + 5f);
            }
            case WX_RAIN: {
                float e = s / 0.888f;
                return Math.max(0.583f * e, 0.44f * e + 3f);
            }
            case WX_FOG: return s * 0.68f;
            default: return s; // 晴（射线直径）与单云（宽顶满盒子）都正好等于盒子宽
        }
    }

    /**
     * 手绘天气符号：盒子 = (x..x+墨迹宽, top..top+s)，s 是时钟/气温那一格的墨迹高。
     * 每种形态先按自己的墨迹高/尺寸比放大到 s，再把墨迹底压到盒子底（=气温基线），
     * 于是图标与左侧时间等高、与气温和两行文字底边齐平。
     */
    private void wxIcon(Canvas c, int kind, float x, float top, float s) {
        if (kind < 0) {
            return;
        }
        fill.setColor(INK);
        line.setColor(INK);
        line.setStrokeWidth(3);
        line.setAntiAlias(true);
        float cx = x + wxIconW(kind, s) / 2f, bot = top + s;
        if (kind == WX_THUNDER) {
            float e = s / 0.968f, cy = bot - 0.54f * e;
            cloudShape(c, cx, cy - 0.12f * e, 0.9f * e);
            c.drawLine(cx - 2, cy + 0.24f * e, cx + 3, cy + 0.38f * e, line);
            c.drawLine(cx + 3, cy + 0.38f * e, cx - 2, cy + 0.54f * e, line);
        } else if (kind == WX_DOTS) {
            // 点半径 2.5px 是绝对值，归一时先从盒子里扣掉
            float e = (s - 5f) / 0.808f, cy = bot - 2.5f - 0.38f * e;
            cloudShape(c, cx, cy - 0.12f * e, 0.9f * e);
            for (int i = -1; i <= 1; i++) {
                c.drawCircle(cx + i * 0.22f * e, cy + 0.38f * e, 2.5f, fill);
            }
        } else if (kind == WX_RAIN) {
            float e = s / 0.888f, cy = bot - 0.46f * e;
            cloudShape(c, cx, cy - 0.12f * e, 0.9f * e);
            for (int i = -1; i <= 1; i++) {
                float rx = cx + i * 0.22f * e;
                c.drawLine(rx, cy + 0.24f * e, rx - 3, cy + 0.46f * e, line);
            }
        } else if (kind == WX_FOG) {
            float gap = (s - 3f) / 2f;
            float w = wxIconW(kind, s);
            for (int i = 0; i < 3; i++) {
                float fy = bot - i * gap;
                c.drawLine(x, fy, x + w, fy, line);
            }
        } else if (kind == WX_SUN) {
            float e = s / 0.94f, cy = top + s / 2f;
            c.drawCircle(cx, cy, e * 0.24f, fill);
            for (int i = 0; i < 8; i++) {
                double a = Math.PI / 4 * i;
                c.drawLine(cx + (float) Math.cos(a) * e * 0.34f, cy + (float) Math.sin(a) * e * 0.34f,
                        cx + (float) Math.cos(a) * e * 0.47f, cy + (float) Math.sin(a) * e * 0.47f, line);
            }
        } else {
            // 单云：宽顶满盒子（再放就横向溢出），所以高只吃到 0.8 格——云本来就是扁的
            float e = s / 0.648f;
            cloudShape(c, cx, bot - 0.18f * e, e);
        }
        line.setStrokeWidth(2);
        line.setAntiAlias(true);
    }

    /** 云：两个圆包 + 一个平顶矩形，纯实心，缩到 40px 见方也认得出来。 */
    private void cloudShape(Canvas c, float cx, float cy, float s) {
        float rBig = s * 0.20f, rSmall = s * 0.14f;
        c.drawCircle(cx - rBig * 0.7f, cy, rBig, fill);
        c.drawCircle(cx + rSmall * 1.2f, cy + s * 0.04f, rSmall, fill);
        c.drawCircle(cx + rSmall * 0.1f, cy - rBig * 0.8f, rSmall * 1.3f, fill);
        c.drawRect(cx - rBig * 0.7f, cy, cx + rSmall * 1.2f, cy + s * 0.04f + rSmall, fill);
    }

    // ---------------------------------------------------------------- flapboard
    /** 翻页槽位：服务端 hash 不随时间变，翻哪一批完全由设备按墙钟决定。 */
    public static int flapSlot(JSONObject band) {
        JSONObject rot = band == null ? null : band.optJSONObject("rotate");
        int every = rot == null ? 10 : rot.optInt("everyMin", 10);
        return (int) (System.currentTimeMillis() / 60000L / Math.max(1, every));
    }

    private void flapboard(Canvas c, JSONObject band, Rect r) {
        JSONObject rot = band.optJSONObject("rotate");
        int visible = rot == null ? 3 : rot.optInt("visible", 3);
        int every = rot == null ? 10 : rot.optInt("everyMin", 10);
        JSONArray rows = band.optJSONArray("rows");
        int n = rows == null ? 0 : rows.length();
        section(c, "额度看板", n + " 个服务 · 每 " + every + " 分翻一批 · 点标题可翻", r);
        if (n == 0) {
            body.setTextSize(28);
            body.setColor(MID);
            c.drawText("未配置任何 Provider", r.left + PAD, r.top + HEAD_H + 40, body);
            body.setColor(INK);
            return;
        }
        int slot = flapSlot(band);
        // 点标题栏手动翻页：偏移量是设备本地的，不进服务端 hash，所以翻一下不会把整屏判脏
        int start = mod(slot + (local == null ? 0 : local.flapOffset(slot)), n);
        int show = Math.max(1, Math.min(visible, n));
        int top = r.top + HEAD_H;
        // 行高由服务端按带高反推下来，设备端不再自己写死 —— 预览与屏幕必须排同一套行
        int rowH = Math.max(34, band.optInt("rowH", 42));
        for (int i = 0; i < show; i++) {
            JSONObject row = rows.optJSONObject(mod(start + i, n));
            flapRow(c, row, new Rect(r.left, top + i * rowH, r.right, top + i * rowH + rowH), i == show - 1);
        }
    }

    // mock .flap：nm176 pc84 bar弹性 qty132 rst118，gap12，行底 2px 实线
    // 行高从服务端拿（42），所以列宽和字号都按这一行排得下为准：名称 24 / 百分比 28 /
    // 进度条 14 / 余量 18 / 重置 16。原来 56 行的 27/34/22/20/18 是给"列表"用的，仪表盘不该这么占。
    private void flapRow(Canvas c, JSONObject row, Rect r, boolean last) {
        if (row == null) {
            return;
        }
        boolean err = row.optString("err").length() > 0;
        boolean low = row.optBoolean("low");
        boolean has = row.optDouble("total", 0) > 0;
        int gap = 12;
        int x = r.left + PAD;

        float nmW = 176, pcW = 84, qtyW = 132, rstW = 118;
        float barL = x + nmW + gap + pcW + gap;
        float barR = r.right - PAD - rstW - gap - qtyW - gap;
        float pad = 4;

        // 名称（低额度反白：mock .flap.low .nm{background:var(--ink);color:var(--pap)}）
        String name = row.optString("name", "—");
        body.setTextSize(24);
        if (low) {
            fill.setColor(INK);
            c.drawRect(x, r.top + pad, x + nmW, r.bottom - pad, fill);
            body.setColor(PAPER);
        } else if (err) {
            body.setColor(MID); // mock .flap.err .nm{opacity:.45}
        }
        c.drawText(ellipsize(body, name, nmW - 12), x + (low ? 6 : 0),
                base(r.top + pad, r.bottom - pad, body), body);
        body.setColor(INK);

        // 百分比
        body.setTextSize(28);
        String p = has ? row.optInt("pct", 0) + "%" : "—";
        float pcX = x + nmW + gap;
        if (low) {
            fill.setColor(INK);
            c.drawRect(pcX, r.top + pad, pcX + pcW, r.bottom - pad, fill);
            body.setColor(PAPER);
        }
        float pW = body.measureText(p);
        c.drawText(p, pcX + pcW - pW, base(r.top + pad, r.bottom - pad, body), body);
        body.setColor(INK);

        // 进度条：2px 墨框 + 底纹竖线 + 墨块
        body.setTextSize(18);
        float bt = r.top + (r.height() - 14) / 2f;
        fill.setColor(Color.rgb(232, 232, 232));
        c.drawRect(barL, bt, barR, bt + 14, fill);
        fill.setColor(Color.rgb(200, 200, 200));
        for (int hx = (int) barL + 9; hx < barR; hx += 10) {
            c.drawRect(hx, bt + 1, hx + 1, bt + 13, fill);
        }
        if (has) {
            fill.setColor(INK);
            float w = (barR - barL) * Math.max(0, Math.min(100, row.optInt("pct", 0))) / 100f;
            c.drawRect(barL, bt, barL + w, bt + 14, fill);
        }
        line.setColor(INK);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        c.drawRect(barL, bt, barR, bt + 14, line);
        line.setAntiAlias(true);

        // 余量 + 重置时间
        body.setTextSize(18);
        // 无数据统一用 "—"，别一格 "—" 一格 "无数据" 让人以为是两种状态
        String qty = ellipsize(body, has
                ? trim(row.optString("left")) + " " + row.optString("unit", "") : "—", qtyW);
        c.drawText(qty, barR + gap + qtyW - body.measureText(qty), base(r.top + pad, r.bottom - pad, body), body);
        body.setTextSize(16);
        bold(false);
        body.setColor(MID);
        String rst = err ? "取数失败" + (row.optBoolean("stale") ? "(旧值)" : "") : row.optString("resetAt", "");
        c.drawText(ellipsize(body, rst, rstW), r.right - PAD - body.measureText(ellipsize(body, rst, rstW)),
                base(r.top + pad, r.bottom - pad, body), body);
        bold(true);
        body.setColor(INK);

        if (!last) {
            ruleH(c, r.left, r.right, r.bottom - 2, 2); // mock .flap{border-bottom:2px}
        }
    }

    /** 在 [top,bottom] 内垂直居中一行字，返回 baseline。 */
    private float base(float top, float bottom, Paint p) {
        Paint.FontMetrics fm = p.getFontMetrics();
        return (top + bottom - (fm.ascent + fm.descent)) / 2f;
    }

    // ---------------------------------------------------------------- news
    private void news(Canvas c, JSONObject band, Rect r) {
        JSONArray items = band.optJSONArray("items");
        int n = items == null ? 0 : items.length();
        int pitch = Math.max(20, band.optInt("pitch", 64));
        int lines = band.optInt("lines", 1);
        JSONObject ref = band.optJSONObject("refresh");
        String hot = band.optString("hotText", "");
        // 有热榜点缀行就顶掉诊断文本：那一行右侧只有 900px 宽，两者放不下。
        // 诊断（条数/行距/在线源）在 /api/probe 和 screen.json 里都看得到，不必占屏。
        String sub = hot.length() > 0 ? hot
                : "共 " + n + " 条"
                + (band.optInt("dropped", 0) > 0 ? " · 另有 " + band.optInt("dropped") + " 条放不下" : "")
                + (ref == null ? "" : " · " + ref.optInt("sourcesOk") + " 个源在线");
        section(c, "今日热点", sub, r);

        for (int i = 0; i < n; i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) {
                continue;
            }
            // 行矩形交给 newsCell：点行开原文的命中测试与绘制必须同一套算式
            newsRow(c, i + 1, it, newsCell(band, r, i), lines, pitch);
        }
    }

    private void newsRow(Canvas c, int no, JSONObject it, Rect r, int lines, int pitch) {
        body.setTextSize(28);
        bold(true);
        body.setColor(INK);
        String idx = String.format("%02d", no);
        c.drawText(idx, r.left + PAD, base(r.top, r.bottom - 2, body), body);

        int x = r.left + PAD + 42;
        String tag = it.optString("tag", "");
        body.setTextSize(17);
        float tw = body.measureText(tag) + 12;
        float tgT = r.top + 6;
        float tgB = r.top + 30;
        line.setColor(INK);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        c.drawRect(x, tgT, x + tw, tgB, line);
        line.setAntiAlias(true);
        c.drawText(tag, x + 6, tgB - 5, body);

        String src = it.optString("src", "");
        body.setTextSize(17);
        bold(false);
        body.setColor(MID);
        float sw = src.length() > 0 ? body.measureText(src) + 10 : 0;
        bold(true);
        body.setColor(INK);
        float tx = x + tw + 10;
        float tw2 = r.right - PAD - sw - tx;
        int max = Math.max(1, lines);
        int ttSize = max > 1 ? 30 : 28;
        body.setTextSize(ttSize); // 量宽和绘制必须同一个字号，否则折行算错
        String[] parts = wrap(body, it.optString("title", ""), Math.max(80, tw2), max);
        int lineH = max > 1 ? 38 : ttSize + 8;

        // 标题没占满就把摘要补进来。服务端已不再按字符数掐标题，这里剩几行算几行。
        body.setTextSize(20);
        String[] sums = parts.length < max
                ? wrap(body, it.optString("sum", ""), Math.max(80, tw2), max - parts.length)
                : new String[0];
        int sumH = 26;

        int textTop = r.top + (r.height() - (parts.length * lineH + sums.length * sumH)) / 2;
        body.setTextSize(ttSize);
        for (int i = 0; i < parts.length; i++) {
            c.drawText(parts[i], tx, textTop + i * lineH + ttSize - 4, body);
        }
        if (sums.length > 0) {
            body.setTextSize(20);
            bold(false);
            body.setColor(MID);
            for (int i = 0; i < sums.length; i++) {
                c.drawText(sums[i], tx, textTop + parts.length * lineH + i * sumH + 18, body);
            }
            bold(true);
            body.setColor(INK);
        }
        if (src.length() > 0) {
            body.setTextSize(17);
            bold(false);
            body.setColor(MID);
            c.drawText(src, r.right - PAD - sw + 10, r.bottom - 12, body);
            bold(true);
            body.setColor(INK);
        }
        if (r.bottom < H - 24) {
            ruleH(c, r.left + PAD, r.right - PAD, r.bottom - 2, 2); // mock .nw 分割线，加粗加深才不消失
        }
    }

    // ---------------------------------------------------------------- poem
    /**
     * 横排对句 + 右侧黄历 + 诗句区右下角一枚白文印。
     * 原来竖排两列只占 172px 高、约 200px 宽，一条 1072 宽的带右侧全是空气，
     * 字号还被压到 29；横排后同一句能放到 46，宜忌各排两行，密度反而上去了。
     * 印章从 #a33 描边框改成黑底白字：16 级灰度下深红只剩一块说不清是什么的灰，
     * 反白才是印泥盖出来的样子。
     */
    private void poem(Canvas c, JSONObject band, JSONObject screen, Rect r) {
        int top = r.top + 8;
        int bot = r.bottom - 6 - RULE;
        JSONObject pick = poemAt(band);
        String l1 = pick.optString("line1", "");
        String l2 = pick.optString("line2", "");
        String cite = "—— " + pick.optString("cite", "");

        int divider = r.left + (int) (r.width() * 0.64);
        int vl = r.left + PAD;
        int vr = divider - 18;
        int lineW = vr - vl;            // 两句诗可以铺满整半区
        int citeW = vr - vl - SEAL - 10; // 落款那行右下角是章，得让开

        float citeY = bot - 12;
        float verseBot = citeY - 34;     // 落款自己占一行
        float availH = verseBot - top;

        // 池子扩到几百首之后，现代诗和元曲一句能有十九字。原来只降字号、降到 30 就
        // 硬画，超出分割线也照样泼出去；现在是"先降号、降到底还铺不开就每句折两行"，
        // 折完仍装不下才让 wrap 补省略号 —— 版面是死的 240 高，句子必须让版面。
        int size = 76;
        String[] a1 = null;
        String[] a2 = null;
        int lineH = 0;
        while (true) {
            body.setTextSize(size);
            lineH = size + 12;
            a1 = wrap(body, l1, lineW, 2);
            a2 = wrap(body, l2, lineW, 2);
            boolean cut = ends(a1) || ends(a2);
            boolean tall = (a1.length + a2.length) * lineH + 10 > availH;
            if ((!cut && !tall) || size <= 30) {
                break;
            }
            size -= 2;
        }
        bold(true);
        body.setColor(INK);
        int blockH = (a1.length + a2.length) * lineH + 10;
        float blockTop = top + Math.max(0, (verseBot - top - blockH) / 2f);
        float vy = blockTop;
        for (int i = 0; i < a1.length; i++) {
            c.drawText(a1[i], vl, vy + size - 4, body);
            vy += lineH;
        }
        vy += 10; // 上句与下句之间多留一点，四行的时候才不糊成一整块
        for (int i = 0; i < a2.length; i++) {
            c.drawText(a2[i], vl, vy + size - 4, body);
            vy += lineH;
        }

        body.setTextSize(17);
        bold(false);
        body.setColor(MID);
        c.drawText(ellipsize(body, cite, citeW), vl, citeY, body);
        if (poems(band).length() > 1) {
            body.setTextSize(14);
            body.setColor(FAINT);
            String hint = "点本栏换一句";
            float hintR = vr - SEAL - 10;
            c.drawText(hint, Math.max(vl, hintR - body.measureText(hint)), citeY, body);
        }
        bold(true);
        body.setColor(INK);
        seal(c, band.optString("seal", "静观"), vr - SEAL, bot - SEAL);

        ruleV(c, divider, top, bot, 3);
        poemRight(c, band, screen, r, top, bot, divider);
    }

    /** wrap 折到行数上限时会在末行补省略号 —— 用它判断这一句是不是真被截了。 */
    private static boolean ends(String[] lines) {
        return lines.length > 0 && lines[lines.length - 1].endsWith("…");
    }

    /**
     * 右栏四块：节气标题 / 宜 / 忌 / 语录。
     * 宜忌原来各起一行"宜 备份·整理桌面·…"，折行后续行照样从栏左起步，
     * 宜的第二行和忌的第一行看着是同一堆词，读不出边界 —— 现在把 宜/忌
     * 做成反白小方印，内容悬挂缩进在印右侧，两组之间还多留一次块距，一眼就分开。
     * 纵向不留空洞：先按块量总高，余量摊进三处块距（上限 34，摊不完就整栏居中），
     * 而不是像原来那样把语录钉死在带底，中间空出一条谁也不占的缝。
     */
    private void poemRight(Canvas c, JSONObject band, JSONObject screen, Rect r, int top, int bot, int divider) {
        int rightL = divider + 14;
        int rightR = r.right - PAD;
        int rightW = rightR - rightL;
        int chip = 26;                       // 宜/忌 方印边长
        int contentL = rightL + chip + 8;    // 条目悬挂缩进到印右侧
        int contentW = rightR - contentL;

        String title = band.optString("jieqi");
        if (title.length() == 0) {
            title = band.optString("festival");
        }
        if (title.length() == 0) {
            title = "日常";
        }
        JSONObject meta = screen == null ? null : screen.optJSONObject("meta");
        String lunar = meta == null ? "" : meta.optString("lunar");
        if (lunar.length() > 0) {
            title = title + " · " + lunar;
        }
        JSONObject al = band.optJSONObject("almanac");
        // 分隔符只能用 U+00B7 且不带空格：U+30FB「・」在这套字体里有位宽没笔画，画出来是空洞；
        // 而 U+00B7 的位宽约 29px，再夹两个空格就成了"整理桌面 ·      盘一周"那种大缝。
        String yi = al == null ? "" : join(al.optJSONArray("yi"), "·");
        String ji = al == null ? "" : join(al.optJSONArray("ji"), "·");
        JSONObject q = band.optJSONObject("quote");
        String qt = q == null ? "" : "「" + q.optString("text", "") + "」";
        String qf = q == null ? "" : "—— " + q.optString("from", "");

        // 栏宽只有 350，条目却比原来长：字号从大到小试到"四块加最小块距还装得下"为止
        int headSize = 24;
        int as = 21;
        int qs = 20;
        String[] y = null;
        String[] j = null;
        String[] w = null;
        int ph = 0;
        int pq = 0;
        int ghYi = 0;
        int ghJi = 0;
        int hQ = 0;
        while (true) {
            body.setTextSize(as);
            y = wrap(body, yi, contentW, 3);
            j = wrap(body, ji, contentW, 3);
            ph = as + 5;
            body.setTextSize(qs);
            w = wrap(body, qt, rightW, 2);
            pq = qs + 5;
            ghYi = Math.max(chip, y.length * ph);
            ghJi = Math.max(chip, j.length * ph);
            hQ = w.length * pq + (qf.length() > 0 ? 19 : 0);
            if (headSize + ghYi + ghJi + hQ + 30 <= bot - top || as <= 17) {
                break;
            }
            as--;
            qs--;
        }

        int need = headSize + ghYi + ghJi + hQ;
        // 兜底：忌的条目最长能到七字四条，语录又能带上二十几字，降号到 17 也未必塞得进
        // 223 高。真塞不下就砍行数 —— 宁可少列一条忌、少一行落款，也不能画进下一带。
        if (headSize + ghYi + ghJi + hQ + 30 > bot - top) {
            body.setTextSize(as);
            y = wrap(body, yi, contentW, 2);
            j = wrap(body, ji, contentW, 2);
            ghYi = Math.max(chip, y.length * ph);
            ghJi = Math.max(chip, j.length * ph);
            need = headSize + ghYi + ghJi + hQ;
        }
        if (need + 24 > bot - top) {
            body.setTextSize(qs);
            w = wrap(body, qt, rightW, 1);
            qf = "";
            hQ = w.length * pq;
            need = headSize + ghYi + ghJi + hQ;
        }

        int slack = bot - top - need;
        float gap = Math.min(34, Math.max(10, slack / 3f));
        float y0 = top + Math.max(0, (bot - top - (need + gap * 3)) / 2f);

        bold(true);
        body.setColor(INK);
        body.setTextSize(headSize);
        c.drawText(ellipsize(body, title, rightW), rightL, y0 + headSize * CAP, body);
        float cy = y0 + headSize + gap;

        chipBox(c, "宜", rightL, cy, chip);
        bold(true);
        body.setColor(INK);
        body.setTextSize(as);
        for (int i = 0; i < y.length; i++) {
            c.drawText(y[i], contentL, cy + as * CAP + i * ph, body);
        }
        cy += ghYi + gap;

        chipBox(c, "忌", rightL, cy, chip);
        bold(true);
        body.setColor(INK);
        body.setTextSize(as);
        for (int i = 0; i < j.length; i++) {
            c.drawText(j[i], contentL, cy + as * CAP + i * ph, body);
        }
        cy += ghJi + gap;

        if (qt.length() > 0) {
            bold(false);
            body.setColor(MID);
            body.setTextSize(qs);
            for (int i = 0; i < w.length; i++) {
                c.drawText(w[i], rightL, cy + qs * CAP + i * pq, body);
            }
            cy += w.length * pq;
            body.setTextSize(16);
            c.drawText(ellipsize(body, qf, rightW), rightL, cy + 16 * CAP, body);
        }
        bold(true);
        body.setColor(INK);
    }

    /** 反白小方印：实心方块里一个白字，字身居中。宜忌各一枚，比"宜 "两个字更好认也更占得住位置。 */
    private void chipBox(Canvas c, String glyph, float l, float t, int box) {
        fill.setColor(INK);
        c.drawRect(l, t, l + box, t + box, fill);
        int fs = box - 8;
        body.setColor(PAPER);
        bold(true);
        body.setTextSize(fs);
        c.drawText(glyph, l + (box - body.measureText(glyph)) / 2f, t + (box + fs * CAP) / 2f, body);
        body.setColor(INK);
    }

    /**
     * 白文印：实心方块里反白两个字。字号跟着方印走，两字竖排刚好占满。
     * 位置在诗句区右下角，也就是落款后面 —— 这是书画里压章的地方，不跟黄历抢宽度。
     */
    private void seal(Canvas c, String text, float left, float top) {
        fill.setColor(INK);
        c.drawRect(left, top, left + SEAL, top + SEAL, fill);
        body.setColor(PAPER);
        bold(true);
        int size = 17;
        String s = text.length() > 2 ? text.substring(0, 2) : text;
        body.setTextSize(size);
        float step = (SEAL - size * s.length()) / (s.length() + 1f);
        float y = top + step + size;
        for (int i = 0; i < s.length(); i++) {
            String ch = s.substring(i, i + 1);
            float w = body.measureText(ch);
            c.drawText(ch, left + (SEAL - w) / 2f, y, body);
            y += size + step;
        }
        body.setColor(INK);
    }

    /** 屏上实际显示的那一首：本地轮换索引指向候选列表，越界就退回主推句字段。 */
    private JSONObject poemAt(JSONObject band) {
        JSONArray ps = poems(band);
        if (ps.length() > 0) {
            int idx = local == null ? 0 : local.poemIndex();
            JSONObject o = ps.optJSONObject(mod(idx, ps.length()));
            if (o != null) {
                return o;
            }
        }
        JSONObject one = new JSONObject();
        try {
            one.put("line1", band.optString("line1"));
            one.put("line2", band.optString("line2"));
            one.put("cite", band.optString("cite"));
        } catch (Exception ignored) {
        }
        return one;
    }

    private static JSONArray poems(JSONObject band) {
        JSONArray a = band.optJSONArray("poems");
        return a == null ? new JSONArray() : a;
    }

    // ---------------------------------------------------------------- mid
    private void mid(Canvas c, JSONObject band, JSONObject screen, Rect r) {
        Rect[] cols = midCols(r);
        Rect c1 = cols[0];
        Rect c2 = cols[1]; // 健康 / 打卡
        Rect c3 = cols[2]; // 井字棋
        Rect c4 = cols[3]; // 配置二维码

        // 第一列：倒计时 + 年度进度（mock .mid .h 带 2px 下划线，行与行之间是点线）
        colHead(c, "倒计时", c1.left, c1.top + 8, c1.right);
        JSONArray cd = band.optJSONArray("countdowns");
        int n = cd == null ? 0 : cd.length();
        int yearH = 74;
        int rowsTop = c1.top + 8 + 30;
        int rowsBot = c1.bottom - 6 - RULE - yearH - 4;
        // 行高按"真正会画出来的行数"分：只画前 4 条，配 8 条时若按 n 分，下半区会空出一截
        int shown = Math.max(1, Math.min(4, n));
        int rowH = Math.max(22, Math.min(34, (rowsBot - rowsTop) / shown));
        for (int i = 0; i < n && i < 4; i++) {
            JSONObject o = cd.optJSONObject(i);
            int y = rowsTop + i * rowH;
            body.setTextSize(20);
            String label = o == null ? "" : o.optString("label", "");
            c.drawText(ellipsize(body, label, c1.width() - 2 * PAD - 84), c1.left + PAD, y + 20, body);
            body.setTextSize(22);
            bold(true);
            String days = (o == null ? 0 : o.optInt("days")) + " 天";
            c.drawText(days, c1.right - PAD - body.measureText(days), y + 21, body);
            dashH(c, c1.left + PAD, c1.right - PAD, y + rowH - 2);
        }

        int yTop = c1.bottom - 6 - RULE - yearH;
        JSONObject y = band.optJSONObject("year");
        // 后端在元旦到元宵之间会把这一带换成「农历新年进度」，标题和文字都在 year 里下发
        String yLabel = y == null ? "年度进度" : y.optString("label", "年度进度");
        colHead(c, yLabel, c1.left, yTop, c1.right);
        double pct = y == null ? 0 : y.optDouble("pct", 0);
        body.setTextSize(18);
        bold(false);
        body.setColor(MID);
        // 旧版快照没有 text 字段（云端未升级时会遇到），退回按 doy/total 拼，别留空行
        String yText = y == null ? "无数据" : y.optString("text", "");
        if (yText.length() == 0 && y != null) {
            yText = y.optInt("y") + " 已过 " + y.optInt("doy") + "/" + y.optInt("total") + " 天";
        }
        c.drawText(yText, c1.left + PAD, yTop + 48, body);
        bold(true);
        body.setColor(INK);
        float barT = yTop + 54;
        pbar(c, c1.left + PAD, barT, c1.right - PAD - 60, barT + 16, pct);
        body.setTextSize(18);
        String ps = ((int) Math.rint(pct)) + "%";
        c.drawText(ps, c1.right - PAD - body.measureText(ps), barT + 14, body);

        habits(c, band, screen, c2);

        // 井字棋取代了数独：数独只能看不能动，这一格点下去机器会应招，才算用上了这块屏能触摸。
        colHead(c, "井字棋 · 人机", c3.left, c3.top + 8, c3.right);
        Rect g = tttGrid(c3);
        int cell = g.width() / 3;
        line.setColor(FAINT);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        for (int k = 1; k < 3; k++) {
            c.drawLine(g.left + k * cell, g.top + 4, g.left + k * cell, g.bottom - 4, line);
            c.drawLine(g.left + 4, g.top + k * cell, g.right - 4, g.top + k * cell, line);
        }
        line.setAntiAlias(true);
        int[] b = local == null ? new int[9] : local.board();
        bold(true);
        for (int i = 0; i < 9; i++) {
            Rect rc = tttCell(g, i);
            float cx = rc.left + rc.width() / 2f;
            float cy = rc.top + rc.height() / 2f;
            if (b[i] == TicTacToe.HUMAN) {
                markX(c, rc, INK);
            } else if (b[i] == TicTacToe.MACHINE) {
                markO(c, rc, INK);
            }
        }
        body.setTextSize(17);
        bold(false);
        body.setColor(MID);
        String score = local == null ? "点格子落子"
                : "今日 胜 " + local.wins() + " · 负 " + local.losses() + " · 平 " + local.draws();
        c.drawText(ellipsize(body, score, c3.width() - 2 * PAD), c3.left + PAD, g.bottom + 20, body);
        bold(true);
        body.setColor(INK);

        qrc(c, band, c4);
    }

    /** 健康 / 打卡：名称 + 最近 5 天小方点 + 今日大格 + 连续天数。整行都是热区。 */
    private void habits(Canvas c, JSONObject band, JSONObject screen, Rect col) {
        colHead(c, "健康 / 打卡", col.left, col.top + 8, col.right);
        JSONArray hs = band.optJSONArray("habits");
        int n = hs == null ? 0 : hs.length();
        int rowsTop = col.top + 8 + 30;
        int x0 = col.left + PAD;
        int xR = col.right - PAD;
        String dk = screen == null ? "" : screen.optString("dayKey");
        if (n == 0) {
            body.setTextSize(18);
            bold(false);
            body.setColor(MID);
            c.drawText("后台没配打卡项", x0, rowsTop + 20, body);
            bold(true);
            body.setColor(INK);
            return;
        }
        for (int i = 0; i < n && i < 4; i++) {
            JSONObject h = hs.optJSONObject(i);
            String id = h == null ? "" : h.optString("id", "");
            int ry = rowsTop + i * HABIT_ROW_H;
            float cy = ry + HABIT_ROW_H / 2f;
            body.setTextSize(18);
            bold(true);
            body.setColor(INK);
            c.drawText(ellipsize(body, h == null ? "" : h.optString("name", ""), 62), x0, cy + 6, body);

            // 小点是"连续进度条"：连 N 就从左往右亮 N 格（封顶 5）。
            // 之前按日历排（最右=今天），"未 · 连1"会亮在第 4 格——那是昨天的卡，
            // 但读起来就是数错了。显示语义顺直觉，具体哪几天打过不是这栏要回答的问题。
            int streak = local == null ? 0 : local.streak(id);
            for (int k = 0; k < 5; k++) {
                float dx = x0 + 68 + k * 17;
                dot(c, dx, cy - 5, 10, k < Math.min(streak, 5));
            }
            float tx = x0 + 68 + 5 * 17 + 8;
            boolean today = local != null && local.doneOn(id, dk);
            if (today) {
                fill.setColor(INK);
                c.drawRect(tx, cy - 13, tx + 26, cy + 13, fill);
            } else {
                line.setColor(INK);
                line.setStrokeWidth(3);
                line.setAntiAlias(false);
                c.drawRect(tx, cy - 13, tx + 26, cy + 13, line);
                line.setAntiAlias(true);
            }
            body.setTextSize(15);
            body.setColor(today ? PAPER : MID);
            // "点"字单看有歧义（动词点击 vs 圆点），改成 已/未
            String tag = today ? "已" : "未";
            c.drawText(tag, tx + 13 - body.measureText(tag) / 2f, cy + 5, body);
            body.setColor(INK);
            bold(false);
            body.setTextSize(15);
            String st = local == null ? "" : "连 " + streak;
            c.drawText(st, xR - body.measureText(st), cy + 5, body);
            bold(true);
            body.setColor(INK);
            dashH(c, x0, xR, ry + HABIT_ROW_H - 2);
        }
        body.setTextSize(14);
        bold(false);
        body.setColor(FAINT);
        c.drawText(ellipsize(body, "点整行打卡·连N亮N格", col.width() - 2 * PAD),
                x0, rowsTop + Math.min(n, 4) * HABIT_ROW_H + 14, body);
        bold(true);
        body.setColor(INK);
    }

    private void dot(Canvas c, float x, float y, float side, boolean on) {
        if (on) {
            fill.setColor(INK);
            c.drawRect(x, y, x + side, y + side, fill);
            return;
        }
        line.setColor(FAINT);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        c.drawRect(x, y, x + side, y + side, line);
        line.setAntiAlias(true);
    }

    /** 井字棋的两枚棋子：× 用两条粗墨线，○ 用空心圆，16 级灰度下一眼分得开。 */
    private void markX(Canvas c, Rect rc, int color) {
        int m = Math.max(10, rc.width() / 5);
        line.setColor(color);
        line.setStrokeWidth(6);
        line.setAntiAlias(false);
        c.drawLine(rc.left + m, rc.top + m, rc.right - m, rc.bottom - m, line);
        c.drawLine(rc.right - m, rc.top + m, rc.left + m, rc.bottom - m, line);
        line.setAntiAlias(true);
    }

    private void markO(Canvas c, Rect rc, int color) {
        int m = Math.max(10, rc.width() / 5);
        line.setColor(color);
        line.setStrokeWidth(6);
        RectF o = new RectF(rc.left + m, rc.top + m, rc.right - m, rc.bottom - m);
        c.drawOval(o, line);
    }

    /** 配置列：一枚真二维码 + 地址小字。扫码进的是后台首页，口令仍要手输。 */
    private void qrc(Canvas c, JSONObject band, Rect col) {
        colHead(c, "配置", col.left, col.top + 8, col.right);
        JSONObject qr = band.optJSONObject("qr");
        int x0 = col.left + PAD, xR = col.right - PAD;
        int availH = col.bottom - 6 - RULE - (col.top + 8 + 30);
        if (qr == null || qr.optInt("size") <= 0) {
            body.setTextSize(17);
            bold(false);
            body.setColor(MID);
            c.drawText("二维码未启用", x0, col.top + 62, body);
            bold(true);
            body.setColor(INK);
            return;
        }
        int size = qr.optInt("size");
        JSONArray rows = qr.optJSONArray("rows");
        int px = Math.max(3, Math.min(Math.min(xR - x0, availH - 34) / (size + 2), 8));
        int side = px * size;
        int ox = col.left + (col.width() - side) / 2;
        int oy = col.top + 8 + 30 + Math.max(0, (availH - 34 - side) / 2);
        fill.setColor(PAPER);
        c.drawRect(ox - px * 2, oy - px * 2, ox + side + px * 2, oy + side + px * 2, fill);
        fill.setColor(INK);
        for (int y = 0; y < size && y < rows.length(); y++) {
            String row = rows.optString(y);
            for (int x = 0; x < size && x < row.length(); x++) {
                if (row.charAt(x) == '1') {
                    c.drawRect(ox + x * px, oy + y * px, ox + (x + 1) * px, oy + (y + 1) * px, fill);
                }
            }
        }
        body.setTextSize(13);
        bold(false);
        body.setColor(MID);
        String url = qr.optString("url", "");
        String[] w = wrap(body, url, col.width() - 2 * PAD, 2);
        for (int i = 0; i < w.length; i++) {
            c.drawText(w[i], x0, oy + side + px * 2 + 14 + i * 16, body);
        }
        bold(true);
        body.setColor(INK);
    }

    // ---------------------------------------------------------------- 触摸共用几何
    // 绘制与命中测试必须共用同一套算式，否则"画在这儿、点在那儿"最难查。

    /** 中带四列：左三列等宽 + 最右固定宽的二维码列（与配置页 .mid 的 flex 尺寸一致）。 */
    public static Rect[] midCols(Rect r) {
        int l = r.left, rr = r.right;
        int each = (rr - l - 3 * MID_GAP - QR_COL_W) / 3;
        Rect[] out = new Rect[4];
        int x = l;
        for (int i = 0; i < 3; i++) {
            out[i] = new Rect(x, r.top, x + each, r.bottom);
            x += each + MID_GAP;
        }
        out[3] = new Rect(x, r.top, rr, r.bottom);
        return out;
    }

    public static Rect habitRow(Rect mid, int i) {
        Rect col = midCols(mid)[1];
        int top = col.top + 8 + 30 + i * HABIT_ROW_H;
        return new Rect(col.left, top, col.right, top + HABIT_ROW_H);
    }

    public static Rect tttGrid(Rect col) {
        int top = col.top + 8 + 30 + 4;
        int bot = col.bottom - 6 - RULE - 26;
        int side = Math.min(col.width() - 2 * PAD, bot - top);
        side -= side % 3;
        int ox = col.left + (col.width() - side) / 2;
        return new Rect(ox, top, ox + side, top + side);
    }

    public static Rect tttCell(Rect grid, int i) {
        int s = grid.width() / 3;
        int row = i / 3, col = i % 3;
        return new Rect(grid.left + col * s, grid.top + row * s, grid.left + (col + 1) * s, grid.top + (row + 1) * s);
    }

    /** 命中测试入口：调用方只有整条中带矩形，先推列再推格子。 */
    public static Rect tttCellInMid(Rect mid, int i) {
        return tttCell(tttGrid(midCols(mid)[2]), i);
    }

    /** 新闻行 i 的矩形：必须与 news() 的排布逐字一致，点行开原文才点得准。 */
    public static Rect newsCell(JSONObject band, Rect r, int i) {
        JSONArray items = band.optJSONArray("items");
        int n = items == null ? 0 : items.length();
        int pitch = Math.max(20, band.optInt("pitch", 64));
        int slack = band.optInt("slack", 0);
        int area = r.height() - HEAD_H;
        int top = r.top + HEAD_H + Math.max(0, (area - n * pitch) / 2) + slack / 2;
        return new Rect(r.left, top + i * pitch, r.right, top + (i + 1) * pitch);
    }

    /** mock .mid .h：16px 粗体、字距 2、整列宽 2px 墨下划线。 */
    private void colHead(Canvas c, String s, int l, int top, int right) {
        body.setTextSize(19);
        bold(true);
        body.setColor(INK);
        float max = right - l - 2 * PAD;
        while (trackedWidth(s, 2) > max && s.length() > 2) {
            s = s.substring(0, s.length() - 1); // 字距会让宽度比 measureText 大，只能按追踪后的宽裁
        }
        drawTracked(c, s, l + PAD, top + 20, 2);
        ruleH(c, l + PAD, right - PAD, top + 26, 2);
    }

    /** mock .pbar：2px 墨框 + 45° 斜纹底 + 实心进度。 */
    private void pbar(Canvas c, float l, float t, float r, float b, double pct) {
        fill.setColor(PAPER);
        c.drawRect(l, t, r, b, fill);
        int h = (int) (b - t);
        c.save();
        c.clipRect(l, t, r, b);
        line.setColor(Color.rgb(120, 120, 120));
        line.setStrokeWidth(3);
        for (float x = l - h; x < r; x += 6) {
            c.drawLine(x, b, x + h, t, line);
        }
        fill.setColor(INK);
        c.drawRect(l, t, l + (float) ((r - l) * Math.max(0, Math.min(100, pct)) / 100.0), b, fill);
        c.restore();
        line.setColor(INK);
        line.setStrokeWidth(2);
        line.setAntiAlias(false);
        c.drawRect(l, t, r, b, line);
        line.setAntiAlias(true);
    }

    // ---------------------------------------------------------------- lights
    private void lights(Canvas c, JSONObject band, Rect r) {
        JSONArray gs = band.optJSONArray("groups");
        int n = gs == null ? 0 : gs.length();
        if (n == 0) {
            return;
        }
        int top = r.top + 6;
        int bot = r.bottom - 6 - RULE;
        int gap = 11;
        int colW = (r.width() - 2 * PAD - gap * (n - 1)) / n;
        for (int i = 0; i < n; i++) {
            JSONObject g = gs.optJSONObject(i);
            int l = r.left + PAD + i * (colW + gap);
            int rt = l + colW;
            line.setColor(INK);
            line.setStrokeWidth(2);
            line.setAntiAlias(false);
            c.drawRect(l, top, rt, bot, line);
            line.setAntiAlias(true);
            String title = g == null ? "" : g.optString("title", "");
            if (i == 0) {
                title += " " + band.optString("at", "");
            }
            body.setTextSize(18);
            drawTracked(c, ellipsize(body, title, colW - 16), l + 8, top + 22, 1);
            ruleH(c, l + 2, rt - 2, top + 26, 1);
            JSONArray ls = g == null ? null : g.optJSONArray("lines");
            int ln = ls == null ? 0 : ls.length();
            int areaTop = top + 30;
            int areaH = bot - areaTop;
            // 行数由服务端配置决定，装不下就缩字号并按行格垂直居中，宁可小一点也不能被裁
            int rowH = ln == 0 ? areaH : areaH / ln;
            body.setTextSize(Math.max(13, Math.min(17, rowH - 2)));
            bold(false);
            for (int k = 0; k < ln; k++) {
                float t = areaTop + k * rowH, b = areaTop + (k + 1) * rowH;
                c.drawText(ellipsize(body, ls.optString(k), colW - 16), l + 8, base(t, b, body), body);
            }
            bold(true);
            body.setColor(INK);
        }
    }

    // ---------------------------------------------------------------- status
    private void status(Canvas c, JSONObject band, JSONObject screen, Rect r, long nowMs) {
        // mock .st：整条黑底 + 纸色字
        fill.setColor(INK);
        c.drawRect(r.left, r.top, r.right, r.bottom, fill);
        body.setTextSize(17);
        body.setColor(PAPER);
        Calendar cal = cn(nowMs);
        JSONObject ref = screen.optJSONObject("refresh");
        JSONObject meta = screen.optJSONObject("meta");
        JSONObject lock = screen.optJSONObject("lock");
        String left = "JDRead1 · 1072×1448@300 " + two(cal.get(Calendar.HOUR_OF_DAY)) + ":" + two(cal.get(Calendar.MINUTE));
        // 只报状态本身。"→ 彩蛋"删掉：头几次失败时锁屏页其实显示"还没取到"，够阈值才出彩蛋，
        // 箭头把承诺提前了
        String lk = lock == null ? "" : (lock.optBoolean("ok") ? "单向历 OK" : "单向历 " + lock.optString("status", "?"));
        String mid2 = (meta == null ? "" : meta.optString("place")) + " · " + (ref == null ? "" : ref.optString("mode"))
                + " · " + (ref == null ? 0 : ref.optInt("sourcesOk")) + " 源在线";
        String hash = screen.optString("contentHash");
        String right = screen.optString("dayKey") + " hash " + hash.substring(0, Math.min(8, hash.length()))
                + (Eink.hasVendorApi() ? " epd" : " 脏区") + " 电量 " + (battery < 0 ? "--" : battery + "%");
        float base = base(r.top, r.bottom, body);
        c.drawText(left, r.left + PAD, base, body);
        c.drawText(lk, r.left + PAD + body.measureText(left) + 24, base, body);
        c.drawText(mid2, (W - body.measureText(mid2)) / 2f, base, body);
        c.drawText(right, r.right - PAD - body.measureText(right), base, body);
        body.setColor(INK);
    }

    // ---------------------------------------------------------------- 无快照兜底
    /** 第一次同步还没成功 / 后端不可达时，至少屏上有个能看的时钟和原因。 */
    public void drawNotice(Canvas c, String msg, long nowMs, JSONObject screen) {
        Rect r = new Rect(0, 0, W, H);
        fill.setColor(PAPER);
        c.drawRect(r, fill);
        Calendar cal = cn(nowMs);
        body.setColor(INK);
        body.setTextSize(180);
        String hh = two(cal.get(Calendar.HOUR_OF_DAY)) + ":" + two(cal.get(Calendar.MINUTE));
        c.drawText(hh, (W - body.measureText(hh)) / 2f, 620, body);
        body.setTextSize(40);
        String d = two(cal.get(Calendar.MONTH) + 1) + "·" + two(cal.get(Calendar.DAY_OF_MONTH))
                + " 星期" + "日一二三四五六".charAt(cal.get(Calendar.DAY_OF_WEEK) - 1);
        c.drawText(d, (W - body.measureText(d)) / 2f, 700, body);
        body.setTextSize(30);
        body.setColor(MID);
        String[] w = wrap(body, msg, W - 120, 4);
        for (int i = 0; i < w.length; i++) {
            c.drawText(w[i], (W - body.measureText(w[i])) / 2f, 800 + i * 44, body);
        }
        body.setColor(INK);
        body.setTextSize(22);
        String api = "接口 " + (screen == null ? "未配置" : "已配置") + " · vendor 局刷 "
                + (Eink.hasVendorApi() ? "可用" : "不可用(退回脏区)");
        c.drawText(api, (W - body.measureText(api)) / 2f, r.bottom - 60, body);
    }

    // ---------------------------------------------------------------- 工具
    private static Calendar cn(long ms) {
        Calendar c = Calendar.getInstance(TimeZone.getTimeZone("GMT+08:00"));
        c.setTimeInMillis(ms);
        return c;
    }

    private static String two(int v) {
        return v < 10 ? "0" + v : "" + v;
    }

    /** mock 里并列的小字段一律用" · "分隔，不用裸空格。 */
    private static void dot(StringBuilder sb, String s) {
        if (s == null || s.length() == 0) {
            return;
        }
        if (sb.length() > 0) {
            sb.append(" · ");
        }
        sb.append(s);
    }

    private static int mod(int a, int b) {
        int m = a % b;
        return m < 0 ? m + b : m;
    }

    private static String trim(String s) {
        return s == null ? "" : s;
    }

    private static String join(JSONArray a, String sep) {
        if (a == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < a.length(); i++) {
            if (i > 0) {
                sb.append(sep);
            }
            sb.append(a.optString(i));
        }
        return sb.toString();
    }

    static String ellipsize(Paint p, String s, float max) {
        if (s == null || p.measureText(s) <= max) {
            return s == null ? "" : s;
        }
        int n = s.length();
        while (n > 1 && p.measureText(s.substring(0, n) + "…") > max) {
            n--;
        }
        return s.substring(0, n) + "…";
    }

    /** 按字宽折行；CJK 逐字断行，拉丁词尽量不拆。最多 lines 行，装不下的最后一行加省略号。 */
    static String[] wrap(Paint p, String s, float max, int lines) {
        if (s == null) {
            s = "";
        }
        if (lines < 1) {
            lines = 1;
        }
        java.util.List<String> out = new java.util.ArrayList<String>();
        StringBuilder cur = new StringBuilder();
        float width = 0;
        int consumed = 0; // s 里真正消费到的下标，不能用 cur.length()：换行会清空它
        for (int i = 0; i < s.length(); i++) {
            String ch = s.substring(i, i + 1);
            float w = p.measureText(ch);
            boolean cjkBreak = ch.charAt(0) > 0x2e00 || ch.charAt(0) == '，' || ch.charAt(0) == '。';
            if (width + w > max && cur.length() > 0 && (cjkBreak || ch.equals(" ") || cur.length() > 6)) {
                if (out.size() == lines - 1) {
                    // 行数是上限，不是可以扔内容的理由：cur 里已经是这一行的开头，
                    // 连同剩下的部分一起交给 ellipsize，才是"首行 + 省略号"。
                    consumed = i;
                    break;
                }
                out.add(cur.toString());
                cur = new StringBuilder();
                width = 0;
                if (ch.equals(" ") || ch.charAt(0) == '·') {
                    // 断点正好落在分隔符上：丢掉它，别让折出来的第二行以"· "开头。
                    // consumed 必须跟着走 —— 停在被丢掉的这个字符上，末尾
                    // cur + s.substring(consumed) 会把"· xxx"再拼一遍，屏上就成了"··"。
                    consumed = i + 1;
                    continue;
                }
            }
            cur.append(ch);
            width += w;
            consumed = i + 1;
        }
        if (consumed < s.length()) {
            out.add(ellipsize(p, cur + s.substring(consumed), max));
        } else {
            out.add(cur.toString());
        }
        return out.toArray(new String[out.size()]);
    }
}
