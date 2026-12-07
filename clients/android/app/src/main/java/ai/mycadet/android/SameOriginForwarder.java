package ai.mycadet.android;

import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import com.getcapacitor.Bridge;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The Android half of the mobile shell's same-origin contract — the mirror of
 * the iOS {@code SameOriginAPIHandler}. Requests under the forwarded arms
 * ({@code /v1}, {@code /web}, {@code /assistant/assets/}) aimed at the
 * webview's local origin are forwarded over {@link HttpURLConnection} to the
 * environment's control-plane base — the configured self-hosted server, else
 * the baked config's {@code cloudUrl} — and everything else falls through to
 * Capacitor's stock asset server.
 *
 * <p>The webview's local origin serves only baked assets: its SPA fallback
 * would answer a same-origin {@code /v1} fetch with index markup, and nothing
 * serves {@code /web} at all, so this forwarder is the shell's half of the
 * contract (the web dev server proxies {@code /v1}; the desktop shell's
 * {@code app://} handler forwards it; the edge and cloud takeovers route it).
 *
 * <p>Session state rides {@link CookieManager} — the webview's own jar, the
 * same jar the body-ful path ({@code CadetNativeHttpPlugin}) uses: every
 * forwarded response's {@code Set-Cookie} headers are stored against the
 * <em>target</em> origin, and every forward re-attaches the stored cookies
 * for its target in the {@code Cookie} header. The web layer must not expect
 * {@code document.cookie} to see API session cookies — its fetches carry
 * {@code credentials: "include"}, and this forwarder owns the jar.
 *
 * <p>Redirects are followed by hand: the automatic loop would hand the webview
 * a cross-origin {@code Location} (the assistant frame must stay same-origin
 * for the postMessage contract), so the loop lands on the final origin and the
 * response is reported against the URL the page asked for.
 *
 * <p>{@code shouldInterceptRequest} cannot read a request body — the platform
 * exposes none — so body-ful methods (message sends, wake, pairing) route
 * through the {@code CadetNativeHttp} plugin via the injected fetch patch
 * ({@code cadet_http_patch.js}) instead. This plane carries the body-less
 * surface — the GETs and the SSE subscription — where the response can stream
 * straight off the connection, which is the streaming fix from the iOS side
 * applied for free.
 */
final class SameOriginForwarder {
    private static final String[] REQUEST_HEADER_STRIPS = {
        "Accept-Encoding",
        "Connection",
        "Content-Length",
        "Cookie",
        "Host",
        "Keep-Alive",
        "Origin",
        "Referer",
        "Transfer-Encoding",
    };
    private static final String[] RESPONSE_HEADER_STRIPS = {
        "Connection",
        "Content-Encoding",
        "Content-Length",
        "Keep-Alive",
        "Set-Cookie",
        "Transfer-Encoding",
    };

    private final Bridge bridge;
    private final MainActivity activity;

    SameOriginForwarder(Bridge bridge, MainActivity activity) {
        this.bridge = bridge;
        this.activity = activity;
    }

    /**
     * The forward arm for a webview request, or {@code null} to fall through
     * to the stock asset server (the local server intercepts everything aimed
     * at its own origin, so the fall-through is the SPA-fallback path the
     * forward arms exist to bypass).
     */
    WebResourceResponse intercept(WebResourceRequest request) {
        try {
            URI base = controlPlaneBase(bridge, activity.effectiveServer);
            if (base == null) return null;
            URI source = parse(request.getUrl());
            if (source == null || !isLocalOrigin(source, bridge.getConfig())) return null;
            if (isBodyFulMethod(request.getMethod())) return null;
            if (!isForwardedPath(source.getRawPath())) return null;
            return forward(source, base, request.getRequestHeaders());
        } catch (IOException | RuntimeException exception) {
            // A failed subresource forward is routine (an offline moment, a
            // down origin) — report it to the page as a fetch-shaped error,
            // not a crash and not the SPA fallback.
            return errorResponse();
        }
    }

    // ── the control-plane base ────────────────────────────────────────────

    /** The configured self-hosted server wins, else the baked cloud origin. */
    static URI controlPlaneBase(Bridge bridge, URI configured) {
        if (configured != null) return configured;
        String cloud = bridge
            .getConfig()
            .getPluginConfiguration("CadetCloud")
            .getString("cloudUrl");
        if (cloud == null || cloud.isEmpty()) return null;
        try {
            URI parsed = URI.create(cloud.trim());
            return parsed.getScheme() == null || parsed.getHost() == null ? null : parsed;
        } catch (IllegalArgumentException exception) {
            return null;
        }
    }

    // ── the pure gates (unit-tested) ──────────────────────────────────────

    /**
     * The forwarded arms beside the local server's asset serving: the API
     * mount, the assistant frame mount, and the web bundle's asset base.
     * Deliberately not forwarded: the shell's own router surface
     * ({@code /assistant}, {@code /assets/*}), the boundary siblings
     * ({@code /website}, {@code /assistant/assets-old/*}) — the same boundary
     * pins as the iOS handler.
     */
    static boolean isForwardedPath(String path) {
        if (path == null) return false;
        return (
            path.equals("/v1") ||
            path.startsWith("/v1/") ||
            path.equals("/web") ||
            path.startsWith("/web/") ||
            path.startsWith("/assistant/assets/")
        );
    }

    /**
     * Whether a forwarded response composes into the resolution union's
     * {@code empty} arm. The baked cloud base serves the local-bundle boot,
     * and the cloud's auth verdict is not the shell's truth: the cloud URL
     * is not the user's selected origin until they log in, so a device with
     * no configured self-hosted server has a null choice — the {@code empty}
     * arm, not a pairing problem. A logged-in cloud session's resolution
     * (ready/selection) never 401s and passes through; a configured server's
     * webview loads that origin as a network URL, off this forwarder.
     */
    static boolean composesEmptyResolution(URI configuredServer, URI target, int status) {
        return (
            status == 401 &&
            configuredServer == null &&
            target != null &&
            "/v1/assistant".equals(target.getPath())
        );
    }

    /** The {@code empty} resolution arm, serialized. */
    static final String EMPTY_RESOLUTION_BODY = "{\"status\":\"empty\"}";


    /**
     * Whether the method needs a request body the interceptor could never
     * read — the gate that sends the method to the plugin-backed fetch patch
     * instead of this plane.
     */
    static boolean isBodyFulMethod(String method) {
        return !(method == null || method.isEmpty() || method.equals("GET") || method.equals("HEAD"));
    }

    /** Whether the URL is the webview's own local origin (config-derived). */
    static boolean isLocalOrigin(URI url, String androidScheme, String hostname) {
        if (url == null || androidScheme == null || hostname == null) return false;
        return androidScheme.equals(url.getScheme()) && hostname.equals(url.getHost());
    }

    private boolean isLocalOrigin(URI source, com.getcapacitor.CapConfig config) {
        return isLocalOrigin(source, config.getAndroidScheme(), config.getHostname());
    }

    /**
     * The request to fire at the base origin: the source's raw path and query
     * re-anchored onto the base's origin (the base's own path is discarded —
     * the base is an origin, matching the iOS handler's URLComponents swap).
     */
    static URI reanchor(URI base, URI source) {
        if (base == null || source == null) return null;
        String path = source.getRawPath();
        if (path == null || path.isEmpty()) path = "/";
        String query = source.getRawQuery();
        try {
            return new URI(base.getScheme(), base.getRawAuthority(), path, query, null);
        } catch (URISyntaxException exception) {
            return null;
        }
    }

    /**
     * The next hop of a hand-followed redirect: absolute http(s) locations and
     * relative locations resolved against the current target; anything else
     * (foreign schemes, garbage) stops the loop and the last response passes
     * through instead.
     */
    static URI resolveRedirect(URI current, String location) {
        if (current == null || location == null || location.isEmpty()) return null;
        URI resolved;
        try {
            resolved = current.resolve(location.trim()).normalize();
        } catch (IllegalArgumentException exception) {
            return null;
        }
        String scheme = resolved.getScheme();
        if (!"https".equals(scheme) && !"http".equals(scheme)) return null;
        return resolved;
    }

    static String mimeTypeOf(String contentType) {
        if (contentType == null || contentType.isEmpty()) return null;
        int separator = contentType.indexOf(';');
        String mime = (separator == -1 ? contentType : contentType.substring(0, separator)).trim();
        return mime.isEmpty() ? null : mime;
    }

    static String encodingOf(String contentType) {
        if (contentType == null) return null;
        for (String parameter : contentType.split(";")) {
            String trimmed = parameter.trim();
            if (trimmed.toLowerCase().startsWith("charset=")) {
                String charset = trimmed.substring("charset=".length());
                if (charset.length() >= 2 && charset.charAt(0) == '"') {
                    charset = charset.substring(1, charset.length() - 1);
                }
                return charset.isEmpty() ? null : charset;
            }
        }
        return null;
    }

    // ── the cookie jar (shared with the body-ful plugin path) ────────────

    /** Every {@code Set-Cookie} value in a response header map, in order. */
    static List<String> setCookies(Map<String, List<String>> headers) {
        List<String> values = new ArrayList<>();
        if (headers == null) return values;
        for (Map.Entry<String, List<String>> field : headers.entrySet()) {
            if (field.getKey() == null || !"set-cookie".equalsIgnoreCase(field.getKey())) continue;
            if (field.getValue() == null) continue;
            values.addAll(field.getValue());
        }
        return values;
    }

    static void storeCookies(URL target, Map<String, List<String>> headers) {
        List<String> values = setCookies(headers);
        if (values.isEmpty()) return;
        CookieManager jar = CookieManager.getInstance();
        String url = target.toString();
        for (String value : values) {
            jar.setCookie(url, value);
        }
        jar.flush();
    }

    /** The jar's cookies for the target, as the {@code Cookie} header value. */
    static String cookieFor(URL target) {
        String cookies = CookieManager.getInstance().getCookie(target.toString());
        return cookies == null || cookies.isEmpty() ? null : cookies;
    }

    // ── the forward itself ────────────────────────────────────────────────

    private WebResourceResponse forward(URI source, URI base, Map<String, String> requestHeaders)
        throws IOException {
        URI target = reanchor(base, source);
        for (int hop = 0; hop < 5 && target != null; hop++) {
            HttpURLConnection connection = open(target, source, requestHeaders);
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                URI next = resolveRedirect(target, header(connection, "Location"));
                if (next != null) {
                    connection.disconnect();
                    target = next;
                    continue;
                }
            }
            if (composesEmptyResolution(activity.effectiveServer, target, status)) {
                connection.disconnect();
                return emptyResolutionResponse();
            }
            return response(connection, status);
        }
        return errorResponse();
    }

    private WebResourceResponse emptyResolutionResponse() {
        return new WebResourceResponse(
            "application/json",
            "utf-8",
            200,
            "OK",
            new HashMap<>(),
            new ByteArrayInputStream(
                EMPTY_RESOLUTION_BODY.getBytes(StandardCharsets.UTF_8)
            )
        );
    }

    private HttpURLConnection open(URI target, URI source, Map<String, String> requestHeaders)
        throws IOException {
        HttpURLConnection connection = (HttpURLConnection) target.toURL().openConnection();
        connection.setRequestMethod("GET");
        connection.setInstanceFollowRedirects(false);
        // The SSE subscription holds the connection open between events — a
        // finite read timeout would kill an idle stream. Everything else
        // (documents, assets, ordinary API reads) gets a bounded wait.
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout("/v1".equals(prefixOf(target)) ? 0 : 60_000);
        if (requestHeaders != null) {
            for (Map.Entry<String, String> header : requestHeaders.entrySet()) {
                if (isStrippedRequestHeader(header.getKey())) continue;
                connection.setRequestProperty(header.getKey(), header.getValue());
            }
        }
        String cookies = cookieFor(target.toURL());
        if (cookies != null) {
            connection.setRequestProperty("Cookie", cookies);
        }
        return connection;
    }

    private WebResourceResponse response(HttpURLConnection connection, int status) throws IOException {
        String contentType = header(connection, "Content-Type");
        InputStream body = bodyOf(connection, status);
        String reason = reasonFor(status, connection.getResponseMessage());
        storeCookies(connection.getURL(), connection.getHeaderFields());
        return new WebResourceResponse(
            mimeTypeOf(contentType),
            encodingOf(contentType),
            status,
            reason,
            responseHeaders(connection),
            body == null ? new ByteArrayInputStream(new byte[0]) : body
        );
    }

    private static InputStream bodyOf(HttpURLConnection connection, int status) throws IOException {
        if (status < 200 || status == 204 || status == 304) return null;
        if (status >= 400) return connection.getErrorStream();
        return connection.getInputStream();
    }

    private static Map<String, String> responseHeaders(HttpURLConnection connection) {
        Map<String, String> headers = new HashMap<>();
        for (Map.Entry<String, List<String>> field : connection.getHeaderFields().entrySet()) {
            String key = field.getKey();
            if (key == null || isStrippedResponseHeader(key) || field.getValue() == null || field.getValue().isEmpty()) {
                continue;
            }
            headers.put(key, String.join(", ", field.getValue()));
        }
        return headers;
    }

    private static String header(HttpURLConnection connection, String name) {
        for (Map.Entry<String, List<String>> field : connection.getHeaderFields().entrySet()) {
            if (field.getKey() != null && field.getKey().equalsIgnoreCase(name)) {
                List<String> values = field.getValue();
                return values == null || values.isEmpty() ? null : values.get(0);
            }
        }
        return null;
    }

    /** A JSON error the web layer can read as a failed fetch, not markup. */
    private static WebResourceResponse errorResponse() {
        String body = "{\"error\":{\"message\":\"same-origin forward failed\"}}";
        return new WebResourceResponse(
            "application/json",
            null,
            502,
            "Bad Gateway",
            Map.of(),
            new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8))
        );
    }

    /**
     * {@link android.webkit.WebResourceResponse} rejects a null or empty
     * reason phrase — and a connection's message is nullable — so a known
     * phrase per status class, else a generic one.
     */
    private static String reasonFor(int status, String message) {
        if (message != null && !message.isEmpty()) return message;
        switch (status) {
            case 200: return "OK";
            case 301: return "Moved Permanently";
            case 302: return "Found";
            case 304: return "Not Modified";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            case 503: return "Service Unavailable";
            default: return "Status " + status;
        }
    }

    /** The origin-bound headers the body-ful plugin path shares with this plane. */
    static boolean isStrippedRequestHeader(String name) {
        for (String stripped : REQUEST_HEADER_STRIPS) {
            if (stripped.equalsIgnoreCase(name)) return true;
        }
        return false;
    }

    private static boolean isStrippedResponseHeader(String name) {
        for (String stripped : RESPONSE_HEADER_STRIPS) {
            if (stripped.equalsIgnoreCase(name)) return true;
        }
        return false;
    }

    /** The first path segment's mount, for the read-timeout rule. */
    private static String prefixOf(URI target) {
        String path = target.getRawPath();
        if (path == null || !path.startsWith("/")) return "";
        int separator = path.indexOf('/', 1);
        return separator == -1 ? path : path.substring(0, separator);
    }

    private static URI parse(Uri url) {
        if (url == null) return null;
        try {
            return URI.create(url.toString());
        } catch (RuntimeException exception) {
            return null;
        }
    }
}
