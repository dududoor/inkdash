package com.muse.inkdash;

import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** 设备端唯一的出网口：GET + 硬超时。4.4 的 HttpURLConnection 不支持连接池，每次新建即可。 */
public final class Api {
    private static final String TAG = "inkdash-api";
    private static final int CONNECT_MS = 8000;
    private static final int READ_MS = 20000;
    private static final int MAX_BYTES = 6 * 1024 * 1024;

    public static final class Res {
        public int status;
        public String contentType = "";
        public byte[] body;
        public String error;

        public boolean ok() {
            return error == null && status == 200 && body != null;
        }
    }

    private Api() {
    }

    public static Res get(String spec) {
        return get(spec, CONNECT_MS, READ_MS);
    }

    /** 云端探路这类"等不起"的请求单独给短超时，别让一个挂掉的 CDN 拖住整轮同步。 */
    public static Res get(String spec, int connectMs, int readMs) {
        Res r = new Res();
        HttpURLConnection c = null;
        InputStream in = null;
        try {
            URL u = new URL(spec);
            c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(connectMs);
            c.setReadTimeout(readMs);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", "InkDash/1");
            c.setRequestProperty("Accept", "*/*");
            r.status = c.getResponseCode();
            String ct = c.getHeaderField("Content-Type");
            if (ct != null) {
                r.contentType = ct;
            }
            in = r.status >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                r.body = readAll(in);
            }
        } catch (Exception e) {
            r.error = e.getClass().getSimpleName() + ": " + e.getMessage();
            Log.w(TAG, spec + " -> " + r.error);
        } finally {
            Api.close(in);
            if (c != null) {
                c.disconnect();
            }
        }
        return r;
    }

    public static String getText(String spec) {
        return getText(spec, CONNECT_MS, READ_MS);
    }

    public static String getText(String spec, int connectMs, int readMs) {
        Res r = get(spec, connectMs, readMs);
        if (!r.ok()) {
            Log.w(TAG, "取不到 " + spec + " status=" + r.status + " err=" + r.error);
            return null;
        }
        try {
            return new String(r.body, "UTF-8");
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] readAll(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > MAX_BYTES) {
                throw new java.io.IOException("响应超过 " + MAX_BYTES);
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    static void close(java.io.Closeable c) {
        if (c != null) {
            try {
                c.close();
            } catch (Exception ignored) {
            }
        }
    }
}
