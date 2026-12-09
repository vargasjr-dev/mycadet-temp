package ai.mycadet.android;

import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import com.getcapacitor.Bridge;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The Android half of the mobile shell's same-origin contract — the mirror of
 * the iOS {@code SameOriginAPIHandler}, for the shell's one chosen origin.
 * The origin serves its own web app once chosen: the webview boots it as a
 * network URL and same-origin fetches are plain requests, so there is
 * nothing to forward. What remains is the boot with <em>nothing</em> chosen
 * — the local bundle — where the resolution probe composes the union's
 * {@code empty} arm locally instead of asking a backend, and everything else
 * falls through to Capacitor's stock asset server.
 *
 * <p>The helpers the body-ful path ({@code CadetNativeHttpPlugin}) shares —
 * origin checks, reanchoring, header strips, the cookie jar — stay here: the
 * plugin is that plane's only writer, and the origin model holds for it too
 * (a request with no chosen origin never leaves the shell).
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

    private final Bridge bridge;

    SameOriginForwarder(Bridge bridge) {
        this.bridge = bridge;
    }

    /**
     * The local answer for a webview request, or {@code null} to fall through
     * to the stock asset server (the local server intercepts everything aimed
     * at its own origin, so the fall-through is the SPA-fallback path).
     */
    WebResourceResponse intercept(WebResourceRequest request) {
        URI source = parse(request.getUrl());
        if (source == null || !isLocalOrigin(source, bridge.getConfig())) return null;
        return emptyResolutionResponse(source.getPath());
    }

    /**
     * Whether a request composes into the resolution union's {@code empty}
     * arm. The cloud URL is not the user's selected origin until they sign
     * in, so a shell with no chosen origin composes the {@code empty} arm
     * itself — before any backend call — instead of letting a baked default's
     * auth verdict speak for its resolution.
     */
    static boolean composesEmptyResolution(String path) {
        return "/v1/assistant".equals(path);
    }

    /** The {@code empty} resolution arm, or {@code null} for other paths. */
    static WebResourceResponse emptyResolutionResponse(String path) {
        if (!composesEmptyResolution(path)) return null;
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

    /** The {@code empty} resolution arm, serialized. */
    static final String EMPTY_RESOLUTION_BODY = "{\"status\":\"empty\"}";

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

    static URI reanchor(URI base, URI source) {
        try {
            return new URI(
                base.getScheme(),
                base.getRawAuthority(),
                source.getRawPath(),
                source.getRawQuery(),
                null
            );
        } catch (URISyntaxException exception) {
            return null;
        }
    }

    static String cookieFor(URL target) {
        String cookies = CookieManager.getInstance().getCookie(
            target.getProtocol() + "://" + target.getHost()
        );
        return cookies == null || cookies.isEmpty() ? null : cookies;
    }

    static void storeCookies(URL target, Map<String, List<String>> headers) {
        for (String cookie : setCookies(headers)) {
            CookieManager.getInstance().setCookie(
                target.getProtocol() + "://" + target.getHost(),
                cookie
            );
        }
    }

    private static List<String> setCookies(Map<String, List<String>> headers) {
        if (headers == null) return List.of();
        List<String> collected = new ArrayList<>();
        for (Map.Entry<String, List<String>> field : headers.entrySet()) {
            if (!"Set-Cookie".equalsIgnoreCase(field.getKey()) || field.getValue() == null) {
                continue;
            }
            collected.addAll(field.getValue());
        }
        return collected;
    }

    /** The origin-bound headers the body-ful plugin path shares with this plane. */
    static boolean isStrippedRequestHeader(String name) {
        for (String stripped : REQUEST_HEADER_STRIPS) {
            if (stripped.equalsIgnoreCase(name)) return true;
        }
        return false;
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
