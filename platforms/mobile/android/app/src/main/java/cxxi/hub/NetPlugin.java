package cxxi.hub;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The app's side of the hubbies' calls to external APIs (platform.net, app core/net): NetStore
 * goes out, keeps the cache and signs the pictures' paths. Calls run on a pool: one slow API never
 * holds the others.
 */
@CapacitorPlugin(name = "Net")
public class NetPlugin extends Plugin {

    private final ExecutorService pool = Executors.newFixedThreadPool(4);

    private NetStore store() {
        return NetStore.get(getContext());
    }

    @PluginMethod
    public void request(PluginCall call) {
        String url = call.getString("url");
        if (url == null) { fail(call, "invalid", "invalid request"); return; }
        String method = call.getString("method", "GET");
        JSObject rawHeaders = call.getObject("headers", new JSObject());
        String body = call.getString("body");
        boolean binary = Boolean.TRUE.equals(call.getBoolean("binary", false));
        pool.execute(() -> {
            Map<String, String> headers = new HashMap<>();
            Iterator<String> names = rawHeaders.keys();
            while (names.hasNext()) {
                String name = names.next();
                String value = rawHeaders.optString(name, null);
                if (value != null) headers.put(name, value);
            }
            try {
                NetStore.Response res = store().request(url, method, headers, body == null ? null : body.getBytes(StandardCharsets.UTF_8));
                JSObject response = new JSObject();
                response.put("status", res.status);
                JSObject h = new JSObject();
                for (Map.Entry<String, String> e : res.headers.entrySet()) h.put(e.getKey(), e.getValue());
                response.put("headers", h);
                response.put("body", binary ? Base64.encodeToString(res.body, Base64.NO_WRAP) : new String(res.body, StandardCharsets.UTF_8));
                response.put("base64", binary);
                JSObject result = new JSObject();
                result.put("ok", true);
                result.put("response", response);
                call.resolve(result);
            } catch (NetStore.NetException e) {
                fail(call, e.code, e.getMessage());
            } catch (Exception e) {
                fail(call, "network", String.valueOf(e.getMessage()));
            }
        });
    }

    private static void fail(PluginCall call, String code, String message) {
        JSObject result = new JSObject();
        result.put("ok", false);
        result.put("code", code);
        result.put("message", message);
        call.resolve(result);
    }

    @PluginMethod
    public void cacheGet(PluginCall call) {
        String key = call.getString("key");
        if (key == null) { call.resolve(new JSObject()); return; }
        pool.execute(() -> {
            Object[] hit = store().cacheRead("api\n" + key);
            JSObject result = new JSObject();
            if (hit != null) {
                JSONObject meta = (JSONObject) hit[0];
                JSObject entry = new JSObject();
                entry.put("status", meta.optInt("status"));
                entry.put("headers", meta.optJSONObject("headers") == null ? new JSONObject() : meta.optJSONObject("headers"));
                entry.put("body", new String((byte[]) hit[1], StandardCharsets.UTF_8));
                entry.put("expires", meta.optLong("expires"));
                result.put("entry", entry);
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public void cachePut(PluginCall call) {
        String key = call.getString("key");
        JSObject entry = call.getObject("entry");
        Double ttl = call.getDouble("ttlMs");
        if (key == null || entry == null || ttl == null || ttl <= 0 || !entry.has("status") || entry.optString("body", null) == null) {
            JSObject result = new JSObject();
            result.put("stored", false);
            call.resolve(result);
            return;
        }
        pool.execute(() -> {
            store().cacheWrite("api\n" + key, entry.optInt("status"), entry.optJSONObject("headers"), System.currentTimeMillis() + ttl.longValue(), entry.optString("body").getBytes(StandardCharsets.UTF_8));
            JSObject result = new JSObject();
            result.put("stored", true);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void mediaPath(PluginCall call) {
        String hubby = call.getString("hubby");
        String url = call.getString("url");
        JSObject result = new JSObject();
        result.put("path", hubby == null || url == null || !url.startsWith("https://") ? null : store().mediaPath(hubby, url));
        call.resolve(result);
    }
}
