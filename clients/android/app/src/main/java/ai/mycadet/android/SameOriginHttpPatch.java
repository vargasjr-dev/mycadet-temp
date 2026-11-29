package ai.mycadet.android;

import android.content.Context;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/**
 * Loads the injected fetch patch — the JS half of the same-origin contract
 * (see the patch's own header for its division of labor with
 * {@link SameOriginForwarder}). Kept as a raw resource so the patch reads and
 * lints as JavaScript rather than a Java string constant.
 *
 * <p>The loader prepends the webview's own local origin (the bridge's config,
 * the same pair the interceptor's origin gate reads) so the patch gates on
 * the shell's origin, not the page's — a self-hosted app loading remotely
 * patches nothing.
 */
final class SameOriginHttpPatch {
    private static volatile String cached;

    private SameOriginHttpPatch() {}

    static String load(CapConfig config, Context context) {
        String patch = cached;
        if (patch != null) return patch;
        synchronized (SameOriginHttpPatch.class) {
            if (cached == null) {
                cached = read(config, context);
            }
            return cached;
        }
    }

    private static String read(CapConfig config, Context context) {
        String scheme = config.getAndroidScheme();
        String hostname = config.getHostname();
        if (scheme == null || hostname == null) return "";
        String bootstrap =
            "window.__cadetSameOriginLocalOrigin = " +
            quote(scheme + "://" + hostname) +
            ";\n";
        String patch = readResource(context);
        return patch.isEmpty() ? "" : bootstrap + patch;
    }

    private static String quote(String value) {
        return '"' + value.replace("\\", "\\\\").replace("\"", "\\\"") + '"';
    }

    private static String readResource(Context context) {
        try (InputStream stream = context.getResources().openRawResource(R.raw.cadet_http_patch)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = stream.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toString("UTF-8");
        } catch (IOException exception) {
            // A missing patch degrades to the interceptor-only surface — the
            // body-less arms still forward; body-ful sends would fail. Record
            // it so the failure is visible in the native report.
            NativeFailureGuard.record("Unable to read the same-origin fetch patch", exception);
            return "";
        }
    }
}
