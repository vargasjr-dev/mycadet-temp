package ai.mycadet.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public class SameOriginForwarderTest {
    // ── the forward arms (the iOS handler's boundary pins, mirrored) ──────

    @Test
    public void forwardsTheApiMount() {
        assertTrue(SameOriginForwarder.isForwardedPath("/v1"));
        assertTrue(SameOriginForwarder.isForwardedPath("/v1/"));
        assertTrue(SameOriginForwarder.isForwardedPath("/v1/assistants/1/events/"));
        assertTrue(SameOriginForwarder.isForwardedPath("/v1/health"));
    }

    @Test
    public void forwardsTheWebAndAssistantAssetArms() {
        assertTrue(SameOriginForwarder.isForwardedPath("/web"));
        assertTrue(SameOriginForwarder.isForwardedPath("/web/assistant"));
        assertTrue(SameOriginForwarder.isForwardedPath("/web/42/assistants/7/"));
        assertTrue(SameOriginForwarder.isForwardedPath("/assistant/assets/index.js"));
        assertTrue(SameOriginForwarder.isForwardedPath("/assistant/assets/chunk-a1b2.js"));
    }

    @Test
    public void keepsTheShellRouterSurfaceLocal() {
        // The shell's own router surface and asset base are the local
        // server's business — forwarding them would shadow the shell UI.
        assertFalse(SameOriginForwarder.isForwardedPath("/assistant"));
        assertFalse(SameOriginForwarder.isForwardedPath("/assistant/"));
        assertFalse(SameOriginForwarder.isForwardedPath("/assistant/profile"));
        assertFalse(SameOriginForwarder.isForwardedPath("/assets/index.js"));
    }

    @Test
    public void keepsTheBoundarySiblingsLocal() {
        assertFalse(SameOriginForwarder.isForwardedPath("/website"));
        assertFalse(SameOriginForwarder.isForwardedPath("/website/x"));
        assertFalse(SameOriginForwarder.isForwardedPath("/assistant/assets-old/x.js"));
        assertFalse(SameOriginForwarder.isForwardedPath("/assistant/assets"));
        assertFalse(SameOriginForwarder.isForwardedPath("/webfoo"));
        assertFalse(SameOriginForwarder.isForwardedPath("/v10/health"));
    }

    @Test
    public void rejectsNullAndEmptyPaths() {
        assertFalse(SameOriginForwarder.isForwardedPath(null));
        assertFalse(SameOriginForwarder.isForwardedPath(""));
        assertFalse(SameOriginForwarder.isForwardedPath("/"));
    }

    // ── the body-ful gate ─────────────────────────────────────────────────

    @Test
    public void bodyFulMethodsRouteToThePlugin() {
        assertTrue(SameOriginForwarder.isBodyFulMethod("POST"));
        assertTrue(SameOriginForwarder.isBodyFulMethod("PUT"));
        assertTrue(SameOriginForwarder.isBodyFulMethod("PATCH"));
        assertTrue(SameOriginForwarder.isBodyFulMethod("DELETE"));
    }

    @Test
    public void bodyLessMethodsStayOnTheStreamingInterceptor() {
        assertFalse(SameOriginForwarder.isBodyFulMethod("GET"));
        assertFalse(SameOriginForwarder.isBodyFulMethod("HEAD"));
        assertFalse(SameOriginForwarder.isBodyFulMethod(null));
        assertFalse(SameOriginForwarder.isBodyFulMethod(""));
    }

    // ── the fresh-device resolution composition ───────────────────────────

    @Test
    public void unconfiguredOriginResolvesTheIdlessProbeToEmpty() {
        URI probe = URI.create("http://cloud.example/v1/assistant");
        assertTrue(
            SameOriginForwarder.composesEmptyResolution(null, probe, 401)
        );
    }

    @Test
    public void cloudSessionVerdictsAndConfiguredServersForwardUnchanged() {
        URI probe = URI.create("http://cloud.example/v1/assistant");
        assertFalse(
            SameOriginForwarder.composesEmptyResolution(null, probe, 200)
        );
        assertFalse(
            SameOriginForwarder.composesEmptyResolution(
                URI.create("http://mac.local:7840"),
                probe,
                401
            )
        );
        assertFalse(
            SameOriginForwarder.composesEmptyResolution(
                null,
                URI.create("http://cloud.example/v1/assistants/"),
                401
            )
        );
        assertFalse(
            SameOriginForwarder.composesEmptyResolution(
                null,
                URI.create("http://cloud.example/v1/assistant/abc/"),
                401
            )
        );
    }

    // ── the local-origin gate ─────────────────────────────────────────────

    @Test
    public void acceptsTheConfiguredLocalOrigin() throws Exception {
        URI url = new URI("https", "localhost", "/v1/health", null);
        assertTrue(SameOriginForwarder.isLocalOrigin(url, "https", "localhost"));
    }

    @Test
    public void rejectsForeignSchemesHostsAndNulls() throws Exception {
        URI url = new URI("https", "localhost", "/v1/health", null);
        assertFalse(SameOriginForwarder.isLocalOrigin(url, "http", "localhost"));
        assertFalse(SameOriginForwarder.isLocalOrigin(url, "https", "localhost.evil.com"));
        assertFalse(SameOriginForwarder.isLocalOrigin(new URI("https", "app.mycadet.dev", "/v1", null), "https", "localhost"));
        assertFalse(SameOriginForwarder.isLocalOrigin(null, "https", "localhost"));
        assertFalse(SameOriginForwarder.isLocalOrigin(url, null, "localhost"));
        assertFalse(SameOriginForwarder.isLocalOrigin(url, "https", null));
    }

    // ── re-anchoring ──────────────────────────────────────────────────────

    @Test
    public void reanchorsPathAndQueryOntoTheBaseOrigin() throws Exception {
        URI base = new URI("https", "app.mycadet.dev", "/", null);
        URI source = new URI("https", "localhost", "/v1/assistants/1/events/", "since=5", null);

        assertEquals(
            "https://app.mycadet.dev/v1/assistants/1/events/?since=5",
            SameOriginForwarder.reanchor(base, source).toString()
        );
    }

    @Test
    public void reanchoringDiscardsTheBaseOwnPath() throws Exception {
        // The base is an origin — a path baked into it (a tenancy prefix)
        // must not double-apply under the source's path, matching the iOS
        // handler's URLComponents swap.
        URI base = new URI("https", "app.mycadet.dev", "/tenant", null);
        URI source = new URI("https", "localhost", "/v1/health", null);

        assertEquals(
            "https://app.mycadet.dev/v1/health",
            SameOriginForwarder.reanchor(base, source).toString()
        );
    }

    @Test
    public void reanchoringCoversTheEmptyAndNullEdges() throws Exception {
        URI base = new URI("https", "app.mycadet.dev", "/", null);
        URI source = new URI("https", "localhost", null, null);

        assertEquals("https://app.mycadet.dev/", SameOriginForwarder.reanchor(base, source).toString());
        assertNull(SameOriginForwarder.reanchor(null, source));
        assertNull(SameOriginForwarder.reanchor(base, null));
    }

    // ── hand-followed redirects ───────────────────────────────────────────

    @Test
    public void followsAbsoluteAndRelativeLocations() throws Exception {
        URI current = new URI("https", "app.mycadet.dev", "/web/assistant", null);

        assertEquals(
            "https://app.mycadet.dev/web/42/assistants/7/",
            SameOriginForwarder.resolveRedirect(current, "https://app.mycadet.dev/web/42/assistants/7/").toString()
        );
        assertEquals(
            "https://app.mycadet.dev/web/42/assistants/7/",
            SameOriginForwarder.resolveRedirect(current, "/web/42/assistants/7/").toString()
        );
        assertEquals(
            "https://app.mycadet.dev/web/42/assistants/7/",
            SameOriginForwarder.resolveRedirect(current, "42/assistants/7/").toString()
        );
    }

    @Test
    public void stopsAtForeignSchemesAndGarbage() throws Exception {
        URI current = new URI("https", "app.mycadet.dev", "/web/assistant", null);

        assertNull(SameOriginForwarder.resolveRedirect(current, null));
        assertNull(SameOriginForwarder.resolveRedirect(current, ""));
        assertNull(SameOriginForwarder.resolveRedirect(current, "javascript:alert(1)"));
        assertNull(SameOriginForwarder.resolveRedirect(current, "data:text/html,hi"));
        assertNull(SameOriginForwarder.resolveRedirect(null, "/web/42/"));
    }

    // ── content types ─────────────────────────────────────────────────────

    @Test
    public void splitsMimeAndCharset() {
        assertEquals("text/html", SameOriginForwarder.mimeTypeOf("text/html; charset=utf-8"));
        assertEquals("utf-8", SameOriginForwarder.encodingOf("text/html; charset=utf-8"));
        assertEquals("application/json", SameOriginForwarder.mimeTypeOf("application/json"));
        assertNull(SameOriginForwarder.encodingOf("application/json"));
        assertEquals(
            "text/event-stream",
            SameOriginForwarder.mimeTypeOf("text/event-stream;charset=UTF-8")
        );
        assertNull(SameOriginForwarder.mimeTypeOf(null));
        assertNull(SameOriginForwarder.encodingOf(null));
        assertNull(SameOriginForwarder.mimeTypeOf("   "));
    }

    @Test
    public void unwrapsQuotedCharsets() {
        assertEquals("utf-8", SameOriginForwarder.encodingOf("text/html; charset=\"utf-8\""));
        assertNull(SameOriginForwarder.encodingOf("text/html; charset=\"\""));
    }

    // ── the cookie jar shape ──────────────────────────────────────────────

    @Test
    public void collectsSetCookieHeadersCaseInsensitively() {
        Map<String, List<String>> headers = new HashMap<>();
        headers.put("Set-Cookie", List.of("session=a"));
        headers.put("set-cookie", List.of("pairing=b"));
        headers.put("SET-COOKIE", List.of("scope=c"));
        headers.put("Content-Type", List.of("application/json"));
        headers.put(null, List.of("ignored"));

        // Order across distinct header keys is the map's business; every
        // value just has to be collected.
        List<String> collected = SameOriginForwarder.setCookies(headers);
        assertEquals(3, collected.size());
        assertTrue(collected.containsAll(List.of("session=a", "pairing=b", "scope=c")));
    }

    @Test
    public void preservesOrderWithinOneHeaderKey() {
        // A real response delivers every Set-Cookie under one key — order
        // there is meaningful (a later cookie overwrites an earlier one in
        // the jar), so the list order must survive.
        Map<String, List<String>> headers = new HashMap<>();
        headers.put("Set-Cookie", List.of("session=a", "scope=c", "pairing=b"));

        assertEquals(
            List.of("session=a", "scope=c", "pairing=b"),
            SameOriginForwarder.setCookies(headers)
        );
    }

    @Test
    public void toleratesMissingAndMalformedHeaderMaps() {
        assertEquals(List.of(), SameOriginForwarder.setCookies(null));
        assertEquals(List.of(), SameOriginForwarder.setCookies(Map.of()));
        Map<String, List<String>> headers = new HashMap<>();
        headers.put("Set-Cookie", null);
        assertEquals(List.of(), SameOriginForwarder.setCookies(headers));
    }

    // ── the control-plane base short-circuit ──────────────────────────────

    @Test
    public void theConfiguredServerWinsWithoutTouchingTheBridge() {
        URI configured = URI.create("https://selfhosted.example");

        assertEquals(configured, SameOriginForwarder.controlPlaneBase(null, configured));
    }

    // ── the injected patch's contract pins ────────────────────────────────

    @Test
    public void thePatchScriptCarriesTheContractAnchors() throws Exception {
        // Files.readString is Java 11/API 33 — the unit-test compile surface
        // is older, so read the bytes and decode explicitly.
        String patch = new String(
            Files.readAllBytes(Paths.get("src/main/res/raw/cadet_http_patch.js")),
            StandardCharsets.UTF_8
        );

        // One-shot guard, so the page-start and page-load injections compose.
        assertTrue(patch.contains("__cadetSameOriginHttp"));
        // The body-ful bridge and the origin the shell injects.
        assertTrue(patch.contains("CadetNativeHttp"));
        assertTrue(patch.contains("__cadetSameOriginLocalOrigin"));
        // Only body-ful methods route through the plugin; the interceptor
        // owns GET/HEAD (and the SSE subscription).
        assertTrue(patch.contains("POST"));
        assertTrue(patch.contains("__cadetOriginal"));
        // Same-origin frames get the arm as they load (the bridge only
        // exists in the main frame).
        assertTrue(patch.contains("window.frames"));
        assertTrue(patch.contains("contentWindow"));
        // The gate is the local origin, never the page's own origin.
        assertTrue(patch.contains("abs.origin === localOrigin"));
    }
}
