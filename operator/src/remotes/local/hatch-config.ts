/** Apply onboarding settings through the newly hatched assistant's gateway. */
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
  providerConfig?: { baseUrl?: string; models: string[] };
  precollectedApiKey?: string;
  log?: (message: string) => void;
}

// Ordinary defaults are best-effort. An explicit model must be usable
// before onboarding can report success and clear the staged settings.
export async function applyHatchConfig(
  options: ApplyHatchConfigOptions,
): Promise<void> {
  const log = options.log ?? console.log;
  const { provider, providerConfig } = options;
  if (!provider) {
    return;
  }

  if (!options.bearerToken) {
    if (providerConfig) {
      throw new Error(
        "Cannot configure the chat model without a guardian token.",
      );
    }
    log(
      "⚠️  Initial config skipped because the guardian token was not leased.\n" +
        "   The assistant is still hatched. Re-apply with `assistant config set <path> <value>`.",
    );
    return;
  }

  const base = options.gatewayUrl.replace(/\/+$/, "");
  const request = (endpoint: string, body: unknown, method = "POST") =>
    fetch(`${base}/v1/${endpoint}`, {
      method,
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
      const response = await request("inference/provider-connections", {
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
      const response = await request("config/set", {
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

  // These providers have no managed default. Select an explicit profile
  // before handing off to chat, or the first turn falls back to Cadet Cloud.
  if (
    providerConfig &&
    (provider === "openai-compatible" || provider === "ollama")
  ) {
    const { models, baseUrl } = providerConfig;
    const model = models[0];
    if (!model) {
      throw new Error("Choose a chat model before continuing.");
    }
    const name = `${provider}-local`;
    const configure = async (
      endpoint: string,
      body: unknown,
      method?: string,
    ) => {
      const response = await request(endpoint, body, method);
      if (!response.ok) {
        throw new Error(
          `Failed to configure ${provider} at ${endpoint} (HTTP ${response.status}).`,
        );
      }
    };
    const key = provider === "openai-compatible" && options.precollectedApiKey;
    if (key) {
      await configure("secrets", {
        type: "credential",
        name: `${name}:api_key`,
        value: key,
      });
    }
    await configure("inference/provider-connections", {
      name,
      provider,
      ...(provider === "openai-compatible" && {
        base_url: baseUrl,
        models: models.map((id) => ({ id })),
      }),
      ...(key && { credential: `credential/${name}/api_key` }),
    });
    await configure("inference/profiles", {
      name,
      provider,
      model,
      connection: name,
    });
    await configure("inference/active-profile", { name }, "PUT");
  } else {
    await setConfig("llm.default.provider", provider);
  }
  // Anchor recurring schedules to the hatching client's timezone, even if
  // the assistant runs in a UTC container.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) await setConfig("ui.detectedTimezone", zone);
}
