import {
  configPatch,
  secretsPost,
  sttTranscribePost,
} from "@/generated/daemon/sdk.gen";
import { encodeBase64Bytes } from "@/utils/base64";
import { MACOS_NATIVE_STT_PROVIDER_ID } from "@/lib/provider-catalogs";
import { isCancellationError } from "@mycadet/design-library/utils/is-cancellation-error";
import { isNativeDictationSupported } from "@/runtime/native-dictation-partials";
import { getLocalSetting, removeLocalSetting } from "@/utils/local-settings";
import {
  LS_STT_API_KEY_PREFIX,
  LS_STT_PROVIDER,
} from "@/utils/local-settings-keys";

export interface SttTranscribeOk {
  status: "ok";
  text: string;
  providerId: string;
  boundaryId?: string;
}

/**
 * Reasons the daemon's STT pipeline can fail. Mirrors the categories returned
 * by `normalizeSttError` in `assistant/src/stt/daemon-batch-transcriber.ts`,
 * with the addition of `network` for transport-level failures that never
 * reached the daemon.
 */
export type SttFailureReason =
  | "config-missing"
  | "audio-rejected"
  | "auth-failed"
  | "rate-limited"
  | "provider-error"
  | "unavailable"
  | "timeout"
  | "network"
  | "aborted"
  | "unknown";

export interface SttTranscribeFailure {
  status: "error";
  reason: SttFailureReason;
  /** HTTP status code, when the request reached the daemon. */
  httpStatus?: number;
  /** Daemon-supplied error detail, when present. */
  message?: string;
}

export type SttTranscribeOutcome = SttTranscribeOk | SttTranscribeFailure;

const DEFAULT_STT_PROVIDER_ID = "deepgram";

export function prefersMacosNativeStt(): boolean {
  return (
    isNativeDictationSupported() &&
    getLocalSetting(LS_STT_PROVIDER, DEFAULT_STT_PROVIDER_ID) ===
      MACOS_NATIVE_STT_PROVIDER_ID
  );
}

function normalizeSttProviderId(provider: string): string {
  if (provider === "openai" || provider === "whisper") {
    return "openai-whisper";
  }
  return provider;
}

function credentialProviderForSttProvider(provider: string): string {
  switch (normalizeSttProviderId(provider)) {
    case "openai-whisper":
      return "openai";
    case "google-gemini":
      return "gemini";
    default:
      return normalizeSttProviderId(provider);
  }
}

function legacyKeyAliases(provider: string): string[] {
  const normalized = normalizeSttProviderId(provider);
  const aliases = [normalized];
  if (normalized === "openai-whisper") {
    aliases.push("openai", "whisper");
  }
  return aliases;
}

function readLegacyLocalSttKey(provider: string): string {
  for (const alias of legacyKeyAliases(provider)) {
    const value = getLocalSetting(LS_STT_API_KEY_PREFIX + alias, "");
    if (value.trim()) {
      return value;
    }
  }
  return "";
}

function clearLegacyLocalSttKey(provider: string): void {
  for (const alias of legacyKeyAliases(provider)) {
    removeLocalSetting(LS_STT_API_KEY_PREFIX + alias);
  }
}

async function migrateLegacyLocalSttSettings(
  assistantId: string,
): Promise<boolean> {
  const provider = normalizeSttProviderId(
    getLocalSetting(LS_STT_PROVIDER, DEFAULT_STT_PROVIDER_ID),
  );
  const credentialValue = readLegacyLocalSttKey(provider).trim();
  if (!credentialValue) {
    return false;
  }

  const credentialProvider = credentialProviderForSttProvider(provider);
  try {
    const secretResult = await secretsPost({
      path: { assistant_id: assistantId },
      body: {
        type: "api_key",
        name: credentialProvider,
        value: credentialValue,
      },
      throwOnError: true,
    });
    const secretData = secretResult.data;
    if (
      secretData &&
      typeof secretData === "object" &&
      "success" in secretData &&
      secretData.success === false
    ) {
      return false;
    }

    await configPatch({
      path: { assistant_id: assistantId },
      body: {
        services: {
          stt: {
            mode: "your-own",
            provider,
            providers: {},
          },
        },
      },
      throwOnError: true,
    });
  } catch (err) {
    console.warn(
      "postSttTranscribe: legacy STT settings migration failed",
      err,
    );
    return false;
  }

  clearLegacyLocalSttKey(provider);
  return true;
}

function reasonFromHttp(
  status: number,
  message: string | undefined,
): SttFailureReason {
  switch (status) {
    case 400:
      return "audio-rejected";
    case 401:
    case 403:
      return "auth-failed";
    case 429:
      return "rate-limited";
    case 502:
      return "provider-error";
    case 503: {
      const text = (message ?? "").toLowerCase();
      if (
        text.includes("not configured") ||
        text.includes("no speech-to-text")
      ) {
        return "config-missing";
      }
      return "unavailable";
    }
    case 504:
      return "timeout";
    default:
      return "unknown";
  }
}

/** Best-effort extraction of the daemon's textual error detail.
 *
 * The daemon's `httpError()` wraps errors in `{ error: { code, message } }`.
 * Some proxy layers use `{ detail: "..." }` instead.
 * This function handles both shapes.
 */
function extractMessage(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of ["detail", "message"] as const) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) {
        return value;
      }
    }
    // Recurse into `{ error: { message: "..." } }` envelope from httpError().
    if (record.error && typeof record.error === "object") {
      return extractMessage(record.error);
    }
  }
  return undefined;
}

// TODO(atlas): Stream via /v1/stt/stream once the gateway supports browser WebSocket upgrades.
export async function postSttTranscribe(
  audioBlob: Blob,
  assistantId: string,
  signal?: AbortSignal,
): Promise<SttTranscribeOutcome> {
  const audioBase64 = encodeBase64Bytes(
    new Uint8Array(await audioBlob.arrayBuffer()),
  );

  const send = async (): Promise<SttTranscribeOutcome> => {
    let result: Awaited<ReturnType<typeof sttTranscribePost>>;
    try {
      result = await sttTranscribePost({
        path: { assistant_id: assistantId },
        body: {
          audioBase64,
          mimeType: audioBlob.type,
          source: "dictation",
        },
        throwOnError: false,
        signal,
      });
    } catch (err) {
      if (isCancellationError(err)) {
        return { status: "error", reason: "aborted" };
      }
      console.warn("postSttTranscribe: client error", err);
      return { status: "error", reason: "network" };
    }

    const response: Response | undefined = result.response;

    if (!response) {
      const err = result.error;
      if (isCancellationError(err)) {
        return { status: "error", reason: "aborted" };
      }
      console.warn("postSttTranscribe: transport error (no response)", err);
      return { status: "error", reason: "network" };
    }

    if (response.ok) {
      const ok = result.data;
      return {
        status: "ok",
        text: ok?.text ?? "",
        providerId: ok?.providerId ?? "",
        boundaryId: ok?.boundaryId,
      };
    }

    const message = extractMessage(result.error);
    const reason = reasonFromHttp(response.status, message);
    console.warn(
      `postSttTranscribe: HTTP ${response.status} (${reason})${
        message ? `: ${message}` : ""
      }`,
    );
    return { status: "error", reason, httpStatus: response.status, message };
  };

  const migratedBeforeSend = await migrateLegacyLocalSttSettings(assistantId);
  const firstAttempt = await send();
  if (migratedBeforeSend) {
    return firstAttempt;
  }

  if (
    firstAttempt.status !== "error" ||
    firstAttempt.reason !== "config-missing"
  ) {
    return firstAttempt;
  }

  const migratedAfterFailure = await migrateLegacyLocalSttSettings(assistantId);
  if (!migratedAfterFailure) {
    return firstAttempt;
  }
  return send();
}
