/**
 * Hatch-time config values and their delivery to the assistant.
 *
 * Hatch seeds the onboarding provider and the client's detected timezone,
 * and applies them through the assistant's public config API
 * (`POST /v1/config/set`) after the assistant is up — the same API the web
 * client and `assistant config set` use. There is no side channel: a remote
 * hatch and a local hatch speak the same route.
 */

import {
  formatProviderName,
  isSupportedLlmProvider,
} from "../../provider-credentials";

/**
 * Supply the provider choice and timezone from the hatching client.
 *
 * The timezone seed is what keeps zone-less recurring schedules off the
 * container's host clock (UTC): the scheduler resolves a schedule's zone as
 * explicit zone → `ui.userTimezone` → `ui.detectedTimezone` → host clock, and
 * nothing but the web app ever writes the detected tier. Seeding it here pins
 * the zone ONCE, at creation, from the client doing the hatching —
 * deliberately a snapshot, not a per-message sync: a schedule defined in EST
 * must not silently re-anchor when a later message arrives from PST.
 */
export function buildHatchConfigValues(
  provider: string | null | undefined,
): Record<string, string> {
  if (!provider) {
    return {};
  }
  const withProvider: Record<string, string> = {
    "llm.default.provider": provider,
  };

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (timeZone) {
    withProvider["ui.detectedTimezone"] = timeZone;
  }
  return withProvider;
}

export interface ApplyHatchConfigOptions {
  /** The assistant's gateway base URL. */
  gatewayUrl: string;
  /** Guardian bearer token leased for this hatch (settings.write scope). */
  bearerToken?: string;
  /** Flat dot-notation config values to set, e.g. `llm.default.provider`. */
  configValues: Record<string, string>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (message: string) => void;
}

/**
 * Apply hatch config values through the assistant's config API after it
 * wakes. One `POST /v1/config/set` per dotted path — the same route the web
 * client and `assistant config set` use — so local and remote hatches behave
 * identically and every value rides the daemon's validated, hot-applied
 * config write.
 *
 * Best-effort: a failed key logs a warning and the remaining keys still try,
 * mirroring the provider-credential step that follows it. The assistant is
 * still hatched; the values can be re-applied with `assistant config set`.
 */
export async function applyHatchConfig(
  options: ApplyHatchConfigOptions,
): Promise<void> {
  const log = options.log ?? console.log;
  const keys = Object.keys(options.configValues);
  if (keys.length === 0) {
    return;
  }

  if (!options.bearerToken) {
    log(
      "⚠️  Initial config skipped because the guardian token was not leased.\n" +
        "   The assistant is still hatched. Re-apply with `assistant config set <path> <value>`.",
    );
    return;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.gatewayUrl.replace(/\/+$/, "");
  const post = (endpoint: string, body: unknown) =>
    fetchImpl(`${base}/v1/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.bearerToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

  // The Assistant's connection backfill already ran before hatch. The
  // catalog resolves BYOK defaults through this name on the very first turn.
  const provider = options.configValues["llm.default.provider"];
  if (provider && isSupportedLlmProvider(provider)) {
    const name = `${provider}-personal`;
    try {
      const response = await post("inference/provider-connections", {
        name,
        provider,
        label: `${formatProviderName(provider)} (Personal)`,
        credential: `credential/${provider}/api_key`,
      });
      // A retry or a restored workspace may already own this connection.
      if (!response.ok && response.status !== 409) {
        throw new Error(`HTTP ${response.status}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(
        `⚠️  Failed to create ${name}: ${message}. Check the provider connection in Settings before sending a message.`,
      );
    }
  }

  for (const path of keys) {
    try {
      const response = await post("config/set", {
        path,
        value: options.configValues[path],
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}${body ? `: ${body}` : ""}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(
        `⚠️  Failed to apply ${path}: ${message}\n` +
          "   The assistant is still hatched. Re-apply with `assistant config set`.",
      );
    }
  }
}
