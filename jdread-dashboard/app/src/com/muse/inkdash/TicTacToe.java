package com.muse.inkdash;

/**
 * 3x3 井字棋：0 空、1 人(×)、2 机器(○)。
 * 极大极小带"越早赢越值钱"的深度项，所以机器既会堵也会速胜，不会下成一板一眼的机器人。
 * 全树只有 9! 个局面，4.4 的老芯片也是毫秒级，不需要任何剪枝或缓存。
 */
public final class TicTacToe {
    public static final int EMPTY = 0;
    public static final int HUMAN = 1;
    public static final int MACHINE = 2;
    /** 还没下完。 */
    public static final int ONGOING = -1;
    /** 满盘无连线。 */
    public static final int DRAW = 3;

    private static final int[][] LINES = {
        {0, 1, 2}, {3, 4, 5}, {6, 7, 8},
        {0, 3, 6}, {1, 4, 7}, {2, 5, 8},
        {0, 4, 8}, {2, 4, 6}
    };

    private TicTacToe() {
    }

    /** ONGOING / DRAW / HUMAN / MACHINE。 */
    public static int winner(int[] b) {
        for (int i = 0; i < LINES.length; i++) {
            int v = b[LINES[i][0]];
            if (v != EMPTY && v == b[LINES[i][1]] && v == b[LINES[i][2]]) {
                return v;
            }
        }
        for (int i = 0; i < 9; i++) {
            if (b[i] == EMPTY) {
                return ONGOING;
            }
        }
        return DRAW;
    }

    /**
     * 机器最优落子下标，已终局返回 -1。
     * 同分时用当天的 seed 挑一个，否则每天看起来都是同一盘棋，玩两把就腻了。
     */
    public static int move(int[] b, int me, long seed) {
        if (winner(b) != ONGOING) {
            return -1;
        }
        int empty = 0;
        for (int i = 0; i < 9; i++) {
            if (b[i] == EMPTY) {
                empty++;
            }
        }
        if (empty == 9) {
            return (int) (Math.abs(seed) % 9);
        }
        int other = me == HUMAN ? MACHINE : HUMAN;
        int best = -100;
        int[] tied = new int[9];
        int n = 0;
        for (int i = 0; i < 9; i++) {
            if (b[i] != EMPTY) {
                continue;
            }
            b[i] = me;
            int s = score(b, me, other, 1);
            b[i] = EMPTY;
            if (s > best) {
                best = s;
                n = 0;
                tied[n++] = i;
            } else if (s == best) {
                tied[n++] = i;
            }
        }
        return n == 0 ? -1 : tied[(int) (Math.abs(seed) % n)];
    }

    private static int score(int[] b, int me, int turn, int depth) {
        int w = winner(b);
        if (w == me) {
            return 10 - depth;
        }
        if (w == DRAW) {
            return 0;
        }
        if (w != ONGOING) {
            return depth - 10;
        }
        int next = turn == HUMAN ? MACHINE : HUMAN;
        int best = turn == me ? -100 : 100;
        for (int i = 0; i < 9; i++) {
            if (b[i] != EMPTY) {
                continue;
            }
            b[i] = turn;
            int s = score(b, me, next, depth + 1);
            b[i] = EMPTY;
            best = turn == me ? Math.max(best, s) : Math.min(best, s);
        }
        return best;
    }
}
