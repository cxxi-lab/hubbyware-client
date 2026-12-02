package cxxi.hub;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import android.webkit.WebResourceResponse;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.HttpsURLConnection;

/**
 * The hubbies' calls to external APIs, made by this device (server docs/plan-net.md N1), as the
 * desktop's main network/net.ts: the app checks a call against the hubby's hubby.json `net` and
 * asks here (NetPlugin). This side only knows how to go out safely:
 *  - https only, to a public address: the name is resolved first and refused if any address is
 *    private, loopback, link-local… (a hubby never reaches the user's network) — N8;
 *  - no cookies, no redirects followed, bounded request and response, a timeout;
 *  - a disk cache the app fills and reads (N6), pictures included (N7): `net/` in the app's cache,
 *    the least recently used dropped past CACHE_MAX;
 *  - pictures served to a hubby's frame at https://<id>.hubby.localhost/_net/media/<token> (its own
 *    origin), each token signed for that hubby (mediaPath).
 */
public final class NetStore {

    private static final int TIMEOUT_MS = 15_000;
    private static final int MAX_REQUEST = 1024 * 1024;
    private static final int MAX_RESPONSE = 10 * 1024 * 1024;
    private static final long CACHE_MAX = 256L * 1024 * 1024;
    private static final long MEDIA_TTL_MS = 30L * 24 * 3600 * 1000;
    private static final Pattern FORBIDDEN_HEADERS = Pattern.compile("^(host|cookie|cookie2|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*|sec-.*)$", Pattern.CASE_INSENSITIVE);
    private static final List<String> METHODS = Arrays.asList("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD");

    private static NetStore instance;

    private final Context context;
    private byte[] mediaKey;
    private int writesSincePrune = 0;

    private NetStore(Context context) {
        this.context = context.getApplicationContext();
    }

    public static synchronized NetStore get(Context context) {
        if (instance == null) instance = new NetStore(context);
        return instance;
    }

    /** A call that didn't happen (its code for the app: invalid, net_private, too_large, timeout, network). */
    public static final class NetException extends Exception {
        public final String code;

        NetException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    public static final class Response {
        public final int status;
        public final Map<String, String> headers;
        public final byte[] body;

        Response(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }
    }

    // --- addresses ---

    /** Whether an address is one of the internet's (not this device's, its network's, a reserved one). */
    static boolean isPublic(InetAddress address) {
        if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress()
                || address.isSiteLocalAddress() || address.isMulticastAddress()) return false;
        byte[] b = address.getAddress();
        if (address instanceof Inet4Address) {
            int a0 = b[0] & 0xff, a1 = b[1] & 0xff, a2 = b[2] & 0xff;
            if (a0 == 0 || a0 >= 224) return false;
            if (a0 == 100 && a1 >= 64 && a1 <= 127) return false; // CGNAT
            if (a0 == 192 && a1 == 0 && (a2 == 0 || a2 == 2)) return false;
            if (a0 == 198 && (a1 == 18 || a1 == 19)) return false;
            if (a0 == 198 && a1 == 51 && a2 == 100) return false;
            return !(a0 == 203 && a1 == 0 && a2 == 113);
        }
        if (address instanceof Inet6Address) {
            int first = ((b[0] & 0xff) << 8) | (b[1] & 0xff);
            if ((first & 0xfe00) == 0xfc00) return false; // unique local
            if (first == 0x2001 && (b[2] & 0xff) == 0x0d && (b[3] & 0xff) == 0xb8) return false;
            if (first == 0x2002 || first == 0x0064) return false;
            boolean mapped = true;
            for (int i = 0; i < 10; i++) if (b[i] != 0) { mapped = false; break; }
            if (mapped && (b[10] & 0xff) == 0xff && (b[11] & 0xff) == 0xff) {
                try {
                    return isPublic(InetAddress.getByAddress(Arrays.copyOfRange(b, 12, 16)));
                } catch (IOException e) {
                    return false;
                }
            }
        }
        return true;
    }

    // --- requests ---

    public Response request(String rawUrl, String method, Map<String, String> headers, byte[] body) throws NetException {
        URL url;
        try {
            url = new URL(rawUrl);
        } catch (IOException e) {
            throw new NetException("invalid", "invalid url");
        }
        if (!"https".equals(url.getProtocol()) || url.getUserInfo() != null) throw new NetException("invalid", "https only, without credentials in the url");
        String verb = method == null ? "GET" : method.toUpperCase();
        if (!METHODS.contains(verb)) throw new NetException("invalid", "method " + verb + " refused");
        if (body != null && body.length > MAX_REQUEST) throw new NetException("too_large", "request body over 1 MB");
        // the name resolved and checked first: the connection then finds it in the system's cache
        try {
            InetAddress[] addresses = InetAddress.getAllByName(url.getHost());
            if (addresses.length == 0) throw new NetException("network", url.getHost() + " not found");
            for (InetAddress a : addresses) {
                if (!isPublic(a)) throw new NetException("net_private", url.getHost() + " is not a public address");
            }
        } catch (IOException e) {
            throw new NetException("network", url.getHost() + " not found");
        }
        HttpsURLConnection conn = null;
        try {
            conn = (HttpsURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setRequestMethod(verb);
            conn.setRequestProperty("User-Agent", "Hubbyware");
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (headers != null) {
                for (Map.Entry<String, String> h : headers.entrySet()) {
                    String name = h.getKey(), value = h.getValue();
                    if (name == null || value == null || FORBIDDEN_HEADERS.matcher(name).matches() || (name + value).contains("\n") || (name + value).contains("\r")) continue;
                    conn.setRequestProperty(name, value);
                }
            }
            if (body != null && body.length > 0) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body);
                }
            }
            int status = conn.getResponseCode();
            Map<String, String> out = new HashMap<>();
            for (Map.Entry<String, List<String>> h : conn.getHeaderFields().entrySet()) {
                if (h.getKey() == null || h.getKey().toLowerCase().startsWith("set-cookie")) continue;
                out.put(h.getKey().toLowerCase(), String.join(", ", h.getValue()));
            }
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            if (in != null) {
                try (InputStream stream = in) {
                    byte[] buffer = new byte[16384];
                    int n;
                    while ((n = stream.read(buffer)) != -1) {
                        if (bytes.size() + n > MAX_RESPONSE) throw new NetException("too_large", "response over 10 MB");
                        bytes.write(buffer, 0, n);
                    }
                }
            }
            return new Response(status, out, bytes.toByteArray());
        } catch (java.net.SocketTimeoutException e) {
            throw new NetException("timeout", "no answer within 15 s");
        } catch (IOException e) {
            throw new NetException("network", String.valueOf(e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // --- cache ---

    private File dir() {
        File dir = new File(context.getCacheDir(), "net");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private File file(String key, String ext) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : hash) hex.append(String.format("%02x", b));
            return new File(dir(), hex + "." + ext);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    /** An entry still fresh: { status, headers, expires } and its body; null otherwise. */
    public synchronized Object[] cacheRead(String key) {
        File meta = file(key, "meta");
        if (!meta.exists()) return null;
        try {
            JSONObject m = new JSONObject(new String(readAll(new FileInputStream(meta)), StandardCharsets.UTF_8));
            if (m.optLong("expires") < System.currentTimeMillis()) {
                meta.delete();
                file(key, "body").delete();
                return null;
            }
            byte[] body = readAll(new FileInputStream(file(key, "body")));
            meta.setLastModified(System.currentTimeMillis());
            return new Object[]{m, body};
        } catch (Exception e) {
            return null;
        }
    }

    public synchronized void cacheWrite(String key, int status, JSONObject headers, long expires, byte[] body) {
        try {
            File bodyFile = file(key, "body");
            File tmp = new File(bodyFile.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(body);
            }
            tmp.renameTo(bodyFile);
            JSONObject m = new JSONObject();
            m.put("expires", expires);
            m.put("status", status);
            m.put("headers", headers == null ? new JSONObject() : headers);
            File metaFile = file(key, "meta");
            File metaTmp = new File(metaFile.getPath() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(metaTmp)) {
                out.write(m.toString().getBytes(StandardCharsets.UTF_8));
            }
            metaTmp.renameTo(metaFile);
        } catch (Exception e) {
            return;
        }
        if (++writesSincePrune >= 50) prune();
    }

    /** Drops the least recently used entries past CACHE_MAX. */
    private void prune() {
        writesSincePrune = 0;
        File[] metas = dir().listFiles((d, name) -> name.endsWith(".meta"));
        if (metas == null) return;
        long total = 0;
        List<File> list = new ArrayList<>(Arrays.asList(metas));
        for (File m : list) total += m.length() + new File(m.getPath().replace(".meta", ".body")).length();
        list.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        Iterator<File> it = list.iterator();
        while (total > CACHE_MAX && it.hasNext()) {
            File m = it.next();
            File body = new File(m.getPath().replace(".meta", ".body"));
            total -= m.length() + body.length();
            m.delete();
            body.delete();
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int n;
            while ((n = stream.read(buffer)) != -1) out.write(buffer, 0, n);
            return out.toByteArray();
        }
    }

    // --- pictures for the frames ---

    private synchronized byte[] key() {
        if (mediaKey != null) return mediaKey;
        SharedPreferences prefs = context.getSharedPreferences("net", Context.MODE_PRIVATE);
        String stored = prefs.getString("media_key", null);
        if (stored != null) mediaKey = Base64.decode(stored, Base64.NO_WRAP);
        if (mediaKey == null || mediaKey.length != 32) {
            mediaKey = new byte[32];
            new SecureRandom().nextBytes(mediaKey);
            prefs.edit().putString("media_key", Base64.encodeToString(mediaKey, Base64.NO_WRAP)).apply();
        }
        return mediaKey;
    }

    private String sign(String hubby, String url) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key(), "HmacSHA256"));
            byte[] sig = mac.doFinal((hubby + "\n" + url).getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(sig, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING).substring(0, 32);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    /** The path, in a hubby's frame, of a picture the app allowed it (an image host it declares). */
    public String mediaPath(String hubby, String url) {
        String token = Base64.encodeToString(url.getBytes(StandardCharsets.UTF_8), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return "/_net/media/" + token + "." + sign(hubby, url);
    }

    private static Map<String, String> mediaHeaders() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "private, max-age=86400");
        return headers;
    }

    private static WebResourceResponse empty(int status, String reason) {
        return new WebResourceResponse("text/plain", "utf-8", status, reason, mediaHeaders(), new ByteArrayInputStream(new byte[0]));
    }

    /** Answers https://<hubby>.hubby.localhost/_net/media/<token>: the picture, from the cache or fetched now. */
    public WebResourceResponse serveMedia(String hubby, String token) {
        int dot = token.lastIndexOf('.');
        String url;
        try {
            url = dot > 0 ? new String(Base64.decode(token.substring(0, dot), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING), StandardCharsets.UTF_8) : "";
        } catch (IllegalArgumentException e) {
            url = "";
        }
        if (url.isEmpty() || !MessageDigest.isEqual(sign(hubby, url).getBytes(StandardCharsets.UTF_8), token.substring(dot + 1).getBytes(StandardCharsets.UTF_8))) {
            return empty(404, "Not Found");
        }
        String cacheKey = "media\n" + url;
        Object[] cached = cacheRead(cacheKey);
        if (cached != null) {
            JSONObject headers = ((JSONObject) cached[0]).optJSONObject("headers");
            String type = headers != null ? headers.optString("content-type", "application/octet-stream") : "application/octet-stream";
            return new WebResourceResponse(type.split(";")[0].trim(), null, 200, "OK", mediaHeaders(), new ByteArrayInputStream((byte[]) cached[1]));
        }
        try {
            Map<String, String> accept = new HashMap<>();
            accept.put("Accept", "image/*");
            Response res = request(url, "GET", accept, null);
            String type = res.headers.containsKey("content-type") ? res.headers.get("content-type") : "";
            if (res.status < 200 || res.status >= 300 || !type.toLowerCase().startsWith("image/")) return empty(res.status >= 400 ? res.status : 502, "Bad Gateway");
            JSONObject h = new JSONObject();
            h.put("content-type", type);
            cacheWrite(cacheKey, 200, h, System.currentTimeMillis() + MEDIA_TTL_MS, res.body);
            return new WebResourceResponse(type.split(";")[0].trim(), null, 200, "OK", mediaHeaders(), new ByteArrayInputStream(res.body));
        } catch (Exception e) {
            return empty(502, "Bad Gateway");
        }
    }
}
