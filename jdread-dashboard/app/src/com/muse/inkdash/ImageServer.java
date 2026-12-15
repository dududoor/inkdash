package com.muse.inkdash;

import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;

/**
 * 设备自己的图片管理服务：同一 Wi-Fi 下用浏览器打开 http://<设备IP>:8787/ 直接传图。
 * 电脑后端不再是必需品——熄屏图、关机图、开机图都由设备本地写盘/写槽。
 *
 * 只做最简单的 HTTP/1.1：GET/POST、固定 Content-Length、一次请求一条连接。
 * 浏览器传图用 fetch(body: File) 原始字节流，不走 multipart，省掉在 4.4 上解析边界的内存开销。
 */
public final class ImageServer {
    public static final int PORT = 8787;
    private static final String TAG = "inkdash-img";
    private static final int MAX_BODY = 4 * 1024 * 1024;
    private static final int MAX_CONN = 4;

    private final MainActivity host;
    private volatile boolean running;
    private ServerSocket server;
    private Thread loop;
    private final java.util.concurrent.atomic.AtomicInteger active =
            new java.util.concurrent.atomic.AtomicInteger();

    public ImageServer(MainActivity h) {
        host = h;
    }

    public synchronized void start() {
        if (running) {
            return;
        }
        running = true;
        loop = new Thread(new Runnable() {
            public void run() {
                acceptLoop();
            }
        }, "img-server");
        loop.setDaemon(true);
        loop.start();
    }

    public synchronized void stop() {
        running = false;
        try {
            if (server != null) {
                server.close();
            }
        } catch (Exception ignored) {
        }
        server = null;
    }

    private void acceptLoop() {
        int fails = 0;
        while (running) {
            try {
                ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(PORT));
                server = ss;
                fails = 0;
                Log.i(TAG, "图片管理页已启动 http://" + host.imgAddr());
                while (running) {
                    final Socket s = ss.accept();
                    if (active.incrementAndGet() > MAX_CONN) {
                        active.decrementAndGet();
                        try {
                            s.close();
                        } catch (Exception ignored) {
                        }
                        continue;
                    }
                    Thread t = new Thread(new Runnable() {
                        public void run() {
                            try {
                                handle(s);
                            } catch (Exception e) {
                                Log.w(TAG, "请求处理异常: " + e);
                            } finally {
                                try {
                                    s.close();
                                } catch (Exception ignored) {
                                }
                                active.decrementAndGet();
                            }
                        }
                    }, "img-http");
                    t.setDaemon(true);
                    t.start();
                }
            } catch (Exception e) {
                if (running) {
                    fails++;
                    Log.w(TAG, "图片管理服务起不来（第 " + fails + " 次）: " + e);
                    try {
                        Thread.sleep(30000);
                    } catch (InterruptedException ignored) {
                        return;
                    }
                }
            }
        }
    }

    private void handle(Socket s) throws Exception {
        long t0 = System.currentTimeMillis();
        s.setSoTimeout(120000);
        InputStream in = new BufferedInputStream(s.getInputStream());
        OutputStream out = s.getOutputStream();

        String line = readLine(in, 8192);
        if (line == null || line.length() == 0) {
            return;
        }
        String[] parts = line.split(" ");
        if (parts.length < 2) {
            send(out, 400, "text/plain", "bad request".getBytes("UTF-8"), null);
            return;
        }
        String method = parts[0].toUpperCase();
        String target = parts[1];

        Map<String, String> headers = new HashMap<String, String>();
        for (int i = 0; i < 64; i++) {
            String h = readLine(in, 8192);
            if (h == null || h.length() == 0) {
                break;
            }
            int c = h.indexOf(':');
            if (c > 0) {
                headers.put(h.substring(0, c).trim().toLowerCase(), h.substring(c + 1).trim());
            }
        }

        String path = target;
        String query = "";
        int q = target.indexOf('?');
        if (q >= 0) {
            path = target.substring(0, q);
            query = target.substring(q + 1);
        }
        Map<String, String> params = parseQuery(query);

        int code = 200;
        try {
            if ("OPTIONS".equals(method)) {
                send(out, 204, null, null, null);
                return;
            }
            if ("GET".equals(method) || "HEAD".equals(method)) {
                if (path.equals("/") || path.equals("/index.html")) {
                    send(out, 200, "text/html; charset=utf-8", host.imgPage(), "no-store");
                } else if (path.equals("/favicon.ico")) {
                    send(out, 204, null, null, null);
                } else if (path.equals("/api/state")) {
                    sendJson(out, host.imgStateJson());
                } else if (path.equals("/img/standby") || path.equals("/img/shutdown")
                        || path.equals("/img/boot")) {
                    byte[] jpg = host.imgThumb(path.substring(5), params.get("id"));
                    if (jpg == null) {
                        code = 404;
                        send(out, 404, "text/plain", "not found".getBytes("UTF-8"), null);
                    } else {
                        send(out, 200, "image/jpeg", jpg, "public, max-age=60");
                    }
                } else {
                    code = 404;
                    send(out, 404, "text/plain", "not found".getBytes("UTF-8"), null);
                }
                return;
            }
            if (!"POST".equals(method)) {
                code = 405;
                send(out, 405, "text/plain", "method not allowed".getBytes("UTF-8"), null);
                return;
            }

            int len = 0;
            try {
                len = Integer.parseInt(headers.containsKey("content-length") ? headers.get("content-length") : "0");
            } catch (Exception ignored) {
            }
            if (len < 0 || len > MAX_BODY) {
                code = 413;
                send(out, 413, "text/plain", "too large".getBytes("UTF-8"), null);
                return;
            }
            byte[] body = readN(in, len);

            if (path.equals("/api/standby")) {
                host.imgStandbyAdd(params.get("name"), body);
            } else if (path.equals("/api/standby/delete")) {
                host.imgStandbyDelete(params.get("id"));
            } else if (path.equals("/api/standby/clear")) {
                host.imgStandbyClear();
            } else if (path.equals("/api/standby/rerender")) {
                host.imgStandbyRerender();
            } else if (path.equals("/api/shutdown")) {
                host.imgShutdownSet(body);
            } else if (path.equals("/api/shutdown/reset")) {
                host.imgShutdownReset();
            } else if (path.equals("/api/boot")) {
                host.imgBootSet(body);
            } else if (path.equals("/api/boot/reset")) {
                host.imgBootReset();
            } else if (path.equals("/api/originals/purge")) {
                host.imgOriginalsPurge();
            } else if (path.equals("/api/originals/restore")) {
                host.imgOriginalsRestore();
            } else {
                code = 404;
                send(out, 404, "text/plain", "not found".getBytes("UTF-8"), null);
                return;
            }
            sendJson(out, "{\"ok\":true}");
        } catch (Exception e) {
            code = 500;
            String msg = e.getMessage() == null ? String.valueOf(e) : e.getMessage();
            sendJson(out, "{\"ok\":false,\"error\":" + quote(msg) + "}");
        } finally {
            Log.i(TAG, method + " " + path + " " + code + " "
                    + (System.currentTimeMillis() - t0) + "ms");
        }
    }

    private static String quote(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') {
                sb.append('\\').append(c);
            } else if (c == '\n') {
                sb.append("\\n");
            } else if (c < 0x20) {
                sb.append(' ');
            } else {
                sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    private static Map<String, String> parseQuery(String q) {
        Map<String, String> map = new HashMap<String, String>();
        if (q == null || q.length() == 0) {
            return map;
        }
        String[] pairs = q.split("&");
        for (int i = 0; i < pairs.length; i++) {
            int eq = pairs[i].indexOf('=');
            String k = eq < 0 ? pairs[i] : pairs[i].substring(0, eq);
            String v = eq < 0 ? "" : pairs[i].substring(eq + 1);
            try {
                map.put(URLDecoder.decode(k, "UTF-8"), URLDecoder.decode(v, "UTF-8"));
            } catch (Exception ignored) {
            }
        }
        return map;
    }

    private static String readLine(InputStream in, int max) throws Exception {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') {
                byte[] a = b.toByteArray();
                int n = a.length;
                if (n > 0 && a[n - 1] == '\r') {
                    n--;
                }
                return new String(a, 0, n, "ISO-8859-1");
            }
            if (b.size() >= max) {
                throw new Exception("header too long");
            }
            b.write(c);
        }
        return b.size() == 0 ? null : b.toString("ISO-8859-1");
    }

    private static byte[] readN(InputStream in, int len) throws Exception {
        byte[] buf = new byte[len];
        int got = 0;
        while (got < len) {
            int n = in.read(buf, got, len - got);
            if (n < 0) {
                throw new Exception("请求体不完整");
            }
            got += n;
        }
        return buf;
    }

    private static void sendJson(OutputStream out, String json) throws Exception {
        send(out, 200, "application/json; charset=utf-8", json.getBytes("UTF-8"), "no-store");
    }

    private static void send(OutputStream out, int code, String type, byte[] body, String cache)
            throws Exception {
        StringBuilder h = new StringBuilder();
        h.append("HTTP/1.1 ").append(code).append(' ').append(reason(code)).append("\r\n");
        h.append("Access-Control-Allow-Origin: *\r\n");
        h.append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
        h.append("Access-Control-Allow-Headers: content-type\r\n");
        if (type != null) {
            h.append("Content-Type: ").append(type).append("\r\n");
        }
        if (cache != null) {
            h.append("Cache-Control: ").append(cache).append("\r\n");
        }
        h.append("Content-Length: ").append(body == null ? 0 : body.length).append("\r\n");
        h.append("Connection: close\r\n\r\n");
        out.write(h.toString().getBytes("ISO-8859-1"));
        if (body != null) {
            out.write(body);
        }
        out.flush();
    }

    private static String reason(int code) {
        switch (code) {
            case 200:
                return "OK";
            case 204:
                return "No Content";
            case 400:
                return "Bad Request";
            case 404:
                return "Not Found";
            case 405:
                return "Method Not Allowed";
            case 413:
                return "Payload Too Large";
            case 500:
                return "Internal Server Error";
            default:
                return "OK";
        }
    }
}
