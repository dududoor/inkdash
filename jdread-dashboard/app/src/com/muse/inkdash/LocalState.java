package com.muse.inkdash;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;

/**
 * 只有设备知道的状态：打卡勾选、井字棋局面、诗词轮换位、看板手动翻页偏移。
 * 这些一律不进 band hash —— 服务端根本不知道它们存在，脏区判定才不会把每一次点屏幕
 * 都误判成"内容变了"而刷掉整条带。
 */
public final class LocalState {
    private static final String FILE = "inkdash-local";
    /** 打卡记录只留这些天，够算连续天数，再多就是无谓的落盘。 */
    private static final int KEEP_DAYS = 45;

    private final SharedPreferences sp;
    private final Set<String> done = new HashSet<String>();
    private final int[] board = new int[9];
    private String day = "";
    private int poemIdx;
    private int wins, losses, draws;
    private int flapOffset;
    private int flapSlot = -1;

    public LocalState(Context c) {
        sp = c.getSharedPreferences(FILE, Context.MODE_PRIVATE);
        split(sp.getString("done", ""));
        day = sp.getString("day", "");
        poemIdx = sp.getInt("poem", 0);
        wins = sp.getInt("w", 0);
        losses = sp.getInt("l", 0);
        draws = sp.getInt("d", 0);
        String b = sp.getString("board", "");
        for (int i = 0; i < 9; i++) {
            int v = i < b.length() ? b.charAt(i) - '0' : 0;
            // 越界的脏值一律归零：不然那一格画不出、点不动、又永远不算终局，整盘死锁
            board[i] = v >= 0 && v <= 2 ? v : 0;
        }
        flapOffset = sp.getInt("fo", 0);
        flapSlot = sp.getInt("fs", -1);
    }

    /** 换日：棋局与战绩归零，诗词回到主推句，打卡记录裁剪到最近 KEEP_DAYS 天。 */
    public void rollTo(String dayKey) {
        if (dayKey == null || dayKey.length() == 0 || dayKey.equals(day)) {
            return;
        }
        day = dayKey;
        Arrays.fill(board, 0);
        wins = 0;
        losses = 0;
        draws = 0;
        poemIdx = 0;
        flapOffset = 0;
        prune();
        save();
    }

    public String day() {
        return day;
    }

    // ---------------------------------------------------------------- 打卡

    public boolean doneOn(String habitId, String dayKey) {
        return done.contains(key(habitId, dayKey));
    }

    /** 点整行都是热区，所以不挑列：勾今天，再点取消。 */
    public boolean toggleToday(String habitId) {
        String k = key(habitId, day);
        boolean added;
        if (done.contains(k)) {
            done.remove(k);
            added = false;
        } else {
            done.add(k);
            added = true;
        }
        save();
        return added;
    }

    /** 截至今天的连续天数；今天还没勾就从昨天起算，免得白天显示 0 打击积极性。 */
    public int streak(String habitId) {
        String d = day;
        if (d.length() < 8) {
            return 0;
        }
        if (!done.contains(key(habitId, d))) {
            d = shift(d, -1);
        }
        int n = 0;
        while (n < KEEP_DAYS && done.contains(key(habitId, d))) {
            n++;
            d = shift(d, -1);
        }
        return n;
    }

    private static String key(String habitId, String dayKey) {
        return habitId + "@" + dayKey;
    }

    /** yyyyMMdd 按公历日回退，字符串可比，所以裁剪记录时直接比大小。 */
    private static String shift(String ymd, int days) {
        try {
            int y = Integer.parseInt(ymd.substring(0, 4));
            int m = Integer.parseInt(ymd.substring(4, 6));
            int dd = Integer.parseInt(ymd.substring(6, 8));
            java.util.Calendar c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("GMT+08:00"));
            c.clear();
            c.set(y, m - 1, dd, 12, 0, 0);
            c.add(java.util.Calendar.DAY_OF_MONTH, days);
            return String.format("%04d%02d%02d", c.get(java.util.Calendar.YEAR),
                    c.get(java.util.Calendar.MONTH) + 1, c.get(java.util.Calendar.DAY_OF_MONTH));
        } catch (Exception e) {
            return ymd;
        }
    }

    private void prune() {
        String cut = shift(day, -KEEP_DAYS);
        Iterator<String> it = done.iterator();
        while (it.hasNext()) {
            String k = it.next();
            int at = k.indexOf('@');
            if (at < 0 || k.substring(at + 1).compareTo(cut) < 0) {
                it.remove();
            }
        }
    }

    private void split(String raw) {
        done.clear();
        if (raw == null || raw.length() == 0) {
            return;
        }
        for (String s : raw.split(",")) {
            if (s.length() > 0) {
                done.add(s);
            }
        }
    }

    private String joined() {
        StringBuilder sb = new StringBuilder();
        for (String s : done) {
            if (sb.length() > 0) {
                sb.append(',');
            }
            sb.append(s);
        }
        return sb.toString();
    }

    // ---------------------------------------------------------------- 井字棋

    public int[] board() {
        return board;
    }

    /** 落子并让机器应招；终局后由 restartIfOver 负责开新局。 */
    public void humanMove(int i, long seed) {
        if (i < 0 || i > 8 || board[i] != TicTacToe.EMPTY || TicTacToe.winner(board) != TicTacToe.ONGOING) {
            return;
        }
        board[i] = TicTacToe.HUMAN;
        if (TicTacToe.winner(board) == TicTacToe.ONGOING) {
            int m = TicTacToe.move(board, TicTacToe.MACHINE, seed);
            if (m >= 0) {
                board[m] = TicTacToe.MACHINE;
            }
        }
        int w = TicTacToe.winner(board);
        if (w == TicTacToe.HUMAN) {
            wins++;
        } else if (w == TicTacToe.MACHINE) {
            losses++;
        } else if (w == TicTacToe.DRAW) {
            draws++;
        }
        // 终局也要落盘：这局的胜负得留在屏上，直到玩家点任意一格开新局
        save();
    }

    /** 终局后再点任意空格即重开，点中即清空。 */
    public boolean restartIfOver() {
        if (TicTacToe.winner(board) == TicTacToe.ONGOING) {
            return false;
        }
        Arrays.fill(board, 0);
        save();
        return true;
    }

    public int wins() {
        return wins;
    }

    public int losses() {
        return losses;
    }

    public int draws() {
        return draws;
    }

    // ---------------------------------------------------------------- 其它

    public int poemIndex() {
        return poemIdx;
    }

    public void nextPoem(int count) {
        if (count <= 0) {
            return;
        }
        poemIdx = (poemIdx + 1) % count;
        save();
    }

    /** 额度带手动翻一批：记下当时的时间槽，槽位自己前进时偏移自动失效。 */
    public void advanceFlap(int slot) {
        if (flapSlot != slot) {
            flapOffset = 0;
            flapSlot = slot;
        }
        flapOffset++;
        save();
    }

    public int flapOffset(int slot) {
        if (flapSlot != slot) {
            flapSlot = slot;
            flapOffset = 0;
        }
        return flapOffset;
    }

    private void save() {
        sp.edit().putString("done", joined()).putString("day", day).putInt("poem", poemIdx)
                .putInt("w", wins).putInt("l", losses).putInt("d", draws)
                .putInt("fo", flapOffset).putInt("fs", flapSlot)
                .putString("board", digits()).apply();
    }

    private String digits() {
        StringBuilder sb = new StringBuilder(9);
        for (int i = 0; i < 9; i++) {
            sb.append((char) ('0' + board[i]));
        }
        return sb.toString();
    }
}
