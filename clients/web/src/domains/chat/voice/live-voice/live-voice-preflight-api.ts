import { livevoicePreflightPost } from "@/generated/daemon/sdk.gen";
import type { LivevoicePreflightPostResponse } from "@/generated/daemon/types.gen";

/**
 * The parsed readiness verdict from `POST /v1/live-voice/preflight`.
 *
 * `ready` → the daemon has a usable STT and TTS provider (managed defaulting
 * has already run server-side) and the live-voice room can be opened.
 * `not-ready` → no usable provider; `missing` lists what's absent and
 * `userMessage` carries the human-readable "configure voice" copy to surface.
 */
export type LiveVoicePreflightVerdict = LivevoicePreflightPostResponse;

export async function preflightLiveVoice(
  assistantId: string,
  signal?: AbortSignal,
): Promise<LiveVoicePreflightVerdict | null> {
  try {
    const { data, response } = await livevoicePreflightPost({
      path: { assistant_id: assistantId },
      throwOnError: false,
      signal,
    });
    if (!response || !response.ok || !data) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}
