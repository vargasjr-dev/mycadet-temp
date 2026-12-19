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

export interface ApplyHatchConfigOptions {
  /** The assistant's gateway base URL. */
  gatewayUrl: string;
  /** Guardian bearer token leased for this hatch (settings.write scope). */
  bearerToken?: string;
  provider: string | null | undefined;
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
  const { provider } = options;
  if (!provider) {
    return;
  }

  if (!options.bearerToken) {
    log(
      "⚠️  Initial config skipped because the guardian token was not leased.\n" +
        "   The assistant is still hatched. Re-apply with `assistant config set <path> <value>`.",
    );
    return;
  }

  const base = options.gatewayUrl.replace(/\/+$/, "");
  const post = (endpoint: string, body: unknown) =>
    fetch(`${base}/v1/${endpoint}`, {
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
  if (isSupportedLlmProvider(provider)) {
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

  async function setConfig(path: string, value: string) {
    try {
      const response = await post("config/set", {
        path,
        value,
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

  await setConfig("llm.default.provider", provider);
  // Anchor recurring schedules to the hatching client's timezone, even if
  // the assistant runs in a UTC container.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) await setConfig("ui.detectedTimezone", zone);
}
