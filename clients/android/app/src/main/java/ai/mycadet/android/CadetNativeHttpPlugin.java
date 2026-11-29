package ai.mycadet.android;

import android.util.Base64;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The body-ful arm of the mobile shell's same-origin contract. The Android
 * interceptor ({@link SameOriginForwarder}) cannot read a request body —
 * {@code WebResourceRequest} exposes none — so the injected fetch patch
 * ({@code cadet_http_patch.js}) re-dispatches body-ful same-origin
 * {@code /v1} fetches (message sends, wake, pairing) through this plugin, and
 * the native side performs the request over {@link HttpURLConnection} against
 * the same control-plane base, with the same {@code CookieManager} jar the
 * interceptor replays.
 *
 * <p>The URL gate is a security boundary, not a nicety: the page can call
 * this plugin with any URL it likes, and the app's cookies must never be
 * attached to a request for a host the page merely convinced the shell to
 * dial — so only the webview's own local origin, only {@code /v1}.
 */
@CapacitorPlugin(name = "CadetNativeHttp")
public class CadetNativeHttpPlugin extends Plugin {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void execute(PluginCall call) {
        String method = call.getString("method");
        String url = call.getString("url");
        if (method == null || method.isEmpty()) {
            call.reject("Missing required option: method");
            return;
        }
        if (url == null || url.isEmpty()) {
            call.reject("Missing required option: url");
            return;
        }
        URI source = parse(url);
        CapConfig config = getBridge().getConfig();
        if (
            source == null ||
            !SameOriginForwarder.isLocalOrigin(source, config.getAndroidScheme(), config.getHostname())
        ) {
            call.reject("CadetNativeHttp only serves the app's own origin");
            return;
        }
        if (source.getPath() == null || !source.getPath().startsWith("/v1")) {
            call.reject("CadetNativeHttp only serves /v1");
            return;
        }
        JSObject headers = call.getObject("headers");
        String body = call.getString("body");
        boolean bodyBase64 = Boolean.TRUE.equals(call.getBoolean("bodyB64"));

        executor.execute(() -> {
            try {
                JSObject result = perform(method, source, headers, body, bodyBase64);
                getActivity().runOnUiThread(() -> call.resolve(result));
            } catch (IOException | RuntimeException exception) {
                getActivity().runOnUiThread(
                    () -> call.reject("The native request failed: " + exception.getMessage())
                );
            }
        });
    }

    private JSObject perform(String method, URI source, JSObject headers, String body, boolean bodyBase64)
        throws IOException {
        URI base = SameOriginForwarder.controlPlaneBase(getBridge(), activity().effectiveServer);
        URI target = base == null ? null : SameOriginForwarder.reanchor(base, source);
        if (target == null) {
            throw new IOException("No control-plane base is configured");
        }
        HttpURLConnection connection = (HttpURLConnection) target.toURL().openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(60_000);
        if (headers != null) {
            java.util.Iterator<String> keys = headers.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object value = headers.opt(key);
                if (key == null || value == null) continue;
                if (SameOriginForwarder.isStrippedRequestHeader(key)) continue;
                connection.setRequestProperty(key, value.toString());
            }
        }
        byte[] payload = payloadBytes(body, bodyBase64);
        if (payload.length > 0 && SameOriginForwarder.isBodyFulMethod(method)) {
            connection.setDoOutput(true);
            if (connection.getRequestProperty("Content-Type") == null) {
                connection.setRequestProperty("Content-Type", "application/json");
            }
            try (OutputStream out = connection.getOutputStream()) {
                out.write(payload);
            }
        }
        String cookies = SameOriginForwarder.cookieFor(target.toURL());
        if (cookies != null) {
            connection.setRequestProperty("Cookie", cookies);
        }
        int status = connection.getResponseCode();
        SameOriginForwarder.storeCookies(connection.getURL(), connection.getHeaderFields());
        byte[] responseBytes = readAll(
            status >= 400 ? connection.getErrorStream() : connection.getInputStream()
        );
        JSObject result = new JSObject();
        result.put("status", status);
        JSObject responseHeaders = new JSObject();
        for (Map.Entry<String, List<String>> field : connection.getHeaderFields().entrySet()) {
            String key = field.getKey();
            if (key == null || field.getValue() == null || field.getValue().isEmpty()) continue;
            if ("set-cookie".equalsIgnoreCase(key)) continue;
            responseHeaders.put(key, String.join(", ", field.getValue()));
        }
        result.put("headers", responseHeaders);
        result.put("bodyB64", Base64.encodeToString(responseBytes, Base64.NO_WRAP));
        return result;
    }

    private byte[] payloadBytes(String body, boolean bodyBase64) {
        if (body == null || body.isEmpty()) return new byte[0];
        if (bodyBase64) {
            try {
                return Base64.decode(body, Base64.NO_WRAP);
            } catch (IllegalArgumentException exception) {
                return body.getBytes(StandardCharsets.UTF_8);
            }
        }
        return body.getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] readAll(InputStream stream) throws IOException {
        if (stream == null) return new byte[0];
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    private MainActivity activity() {
        return (MainActivity) getActivity();
    }

    private static URI parse(String url) {
        try {
            return URI.create(url.trim());
        } catch (RuntimeException exception) {
            return null;
        }
    }
}
