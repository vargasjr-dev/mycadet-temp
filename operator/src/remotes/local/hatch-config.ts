import type { HatchProvider } from "../../hatch-contract";
import {
  formatProviderName,
  isSupportedLlmProvider,
} from "../../provider-credentials";

export interface ApplyHatchConfigOptions {
  gatewayUrl: string;
  bearerToken?: string;
  provider?: HatchProvider | null;
  log?: (message: string) => void;
}

/** Select the assistant's managed defaults through the new gateway. */
export async function applyHatchConfig(
  options: ApplyHatchConfigOptions,
): Promise<void> {
  const log = options.log ?? console.log;
  if (!options.provider) return;
  const { name: provider, model, baseUrl, key } = options.provider;
  if (!options.bearerToken) {
    if (model)
      throw new Error(
        "Cannot configure the chat model without a guardian token.",
      );
    log(
      "⚠️  Initial config skipped because the guardian token was not leased.\n" +
        "   The assistant is still hatched. Re-apply with `assistant config set <path> <value>`.",
    );
    return;
  }

  const base = options.gatewayUrl.replace(/\/+$/, "");
  async function post(endpoint: string, body: unknown) {
    const response = await fetch(`${base}/v1/${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.bearerToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return;
    // Existing personal connections survive retries. Never silently adopt a
    // different endpoint when the user supplied one.
    if (
      response.status === 409 &&
      endpoint === "inference/provider-connections" &&
      !baseUrl
    )
      return;
    throw new Error(
      `Failed to configure ${provider} at ${endpoint} (HTTP ${response.status}).`,
    );
  }

  const name = `${provider}-personal`;
  const catalogKey = isSupportedLlmProvider(provider);
  if (catalogKey || model) {
    // Endpoint keys belong to this connection. Catalog keys are provisioned
    // through the normal provider credential flow after config is applied.
    const endpointKey = provider === "openai-compatible" && key;
    if (endpointKey) {
      await post("secrets", {
        type: "credential",
        name: `${name}:api_key`,
        value: endpointKey,
      });
    }
    try {
      await post("inference/provider-connections", {
        name,
        provider,
        ...(catalogKey && {
          label: `${formatProviderName(provider)} (Personal)`,
          credential: `credential/${provider}/api_key`,
        }),
        ...(baseUrl && { base_url: baseUrl, models: [{ id: model }] }),
        ...(endpointKey && { credential: `credential/${name}/api_key` }),
      });
    } catch (error) {
      if (model) throw error;
      log(
        `⚠️  Failed to create ${name}: ${error}. Check the provider connection in Settings before sending a message.`,
      );
    }
  }

  async function setConfig(path: string, value: unknown) {
    try {
      await post("config/set", { path, value });
    } catch (error) {
      if (model && path === "llm.default") throw error;
      log(
        `⚠️  Failed to apply ${path}: ${error}\n` +
          "   The assistant is still hatched. Re-apply with `assistant config set`.",
      );
    }
  }

  await setConfig("llm.default", { provider, model });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) await setConfig("ui.detectedTimezone", zone);
}
