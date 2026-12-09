/**
 * Registry of per-tool post-execution side effects.
 *
 * Each entry maps one or more tool names to a handler that runs after
 * successful execution. This keeps the main tool executor callback
 * focused on orchestration — adding a new side effect is a single
 * registry entry instead of another if/else branch.
 */

import { isAbsolute, resolve, sep } from "node:path";

import { getConfig } from "../config/loader.js";
import { invalidateEdgeIndex } from "../plugins/defaults/memory/substrate/edge-index.js";
import { invalidatePageIndex } from "../plugins/defaults/memory/substrate/page-index.js";
import { getConceptsDir } from "../plugins/defaults/memory/substrate/page-store.js";
import { broadcastMessage } from "../runtime/assistant-event-hub.js";
import type { ToolExecutionResult } from "../tools/types.js";
import { getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import type { Conversation } from "./conversation.js";
import { isDoordashCommand, updateDoordashProgress } from "./doordash-steps.js";

const log = getLogger("tool-side-effects");

// ── Types ────────────────────────────────────────────────────────────

export interface SideEffectContext {
  ctx: Conversation;
}

export type PostExecutionHook = (
  name: string,
  input: Record<string, unknown>,
  result: ToolExecutionResult,
  sideEffectCtx: SideEffectContext,
) => void | Promise<void>;

// ── Helpers ──────────────────────────────────────────────────────────

// ── Registry ─────────────────────────────────────────────────────────

/**
 * Map of tool names to their post-execution side effect hooks.
 * Hooks only run when `result.isError` is false (checked by the runner).
 */
const postExecutionHooks = new Map<string, PostExecutionHook>();

function registerHook(
  toolNames: string | string[],
  hook: PostExecutionHook,
): void {
  const names = Array.isArray(toolNames) ? toolNames : [toolNames];
  for (const name of names) {
    postExecutionHooks.set(name, hook);
  }
}

registerHook("voice_config_update", (_name, input) => {
  const setting = typeof input.setting === "string" ? input.setting : undefined;
  if (!setting) {
    return;
  }

  const SETTING_TO_KEY: Record<string, string> = {
    activation_key: "pttActivationKey",
    tts_voice_id: "ttsVoiceId",
    tts_provider: "ttsProvider",
    conversation_timeout: "voiceConversationTimeoutSeconds",
    fish_audio_reference_id: "fishAudioReferenceId",
  };
  const key = SETTING_TO_KEY[setting];
  if (!key) {
    return;
  }

  // `ttsVoiceId` is an ElevenLabs concept on the desktop client. When the
  // active provider is managed (cadet) or anything else, the voice lives only
  // in daemon config and hot-applies per turn — the tool skips the client
  // broadcast in that case, so this hook must too, else it would pollute the
  // client's ElevenLabs voice with, e.g., a Deepgram Aura model id.
  if (
    setting === "tts_voice_id" &&
    getConfig().services.tts.provider !== "elevenlabs"
  ) {
    return;
  }

  // Coerce the value to the correct type before broadcasting, matching
  // the validation logic in the tool's execute method.
  const raw = input.value;
  let coerced = raw;
  if (setting === "conversation_timeout") {
    coerced = typeof raw === "number" ? raw : Number(raw);
  } else if (setting === "tts_voice_id" && typeof raw === "string") {
    coerced = raw.trim();
  } else if (setting === "fish_audio_reference_id" && typeof raw === "string") {
    coerced = raw.trim();
  } else if (setting === "tts_provider" && typeof raw === "string") {
    coerced = raw.trim();
  }
  if (
    typeof coerced !== "string" &&
    typeof coerced !== "boolean" &&
    typeof coerced !== "number"
  ) {
    return;
  }
  broadcastMessage({
    type: "client_settings_update",
    key,
    value: coerced,
  });
});

// Invalidate the in-memory v2 edge index and page index when the LLM writes
// or edits a file under `memory/concepts/`. The page-store invalidates on
// programmatic writes; this hook covers consolidation, where the LLM edits
// page frontmatter through the file tools rather than through `writePage`.
function invalidateEdgeIndexIfConceptPage(
  input: Record<string, unknown>,
): void {
  const rawPath = input.path;
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return;
  }
  const workspaceDir = getWorkspaceDir();
  const conceptsRoot = getConceptsDir(workspaceDir);
  const absPath = isAbsolute(rawPath)
    ? resolve(rawPath)
    : resolve(workspaceDir, rawPath);
  const rootWithSep = conceptsRoot.endsWith(sep)
    ? conceptsRoot
    : conceptsRoot + sep;
  if (absPath.startsWith(rootWithSep)) {
    invalidateEdgeIndex(workspaceDir);
    invalidatePageIndex(workspaceDir);
  }
}
registerHook("file_write", (_name, input) =>
  invalidateEdgeIndexIfConceptPage(input),
);
registerHook("file_edit", (_name, input) =>
  invalidateEdgeIndexIfConceptPage(input),
);

// ── Runner ───────────────────────────────────────────────────────────

/**
 * Run all applicable post-execution side effects for a completed tool call.
 * Handles both registry-based hooks and the DoorDash step tracker (which
 * uses its own name-matching logic).
 *
 * Fire-and-forget for production callers; the returned promise lets tests
 * await async hooks. Hook failures are logged, never propagated.
 */
export async function runPostExecutionSideEffects(
  name: string,
  input: Record<string, unknown>,
  result: ToolExecutionResult,
  sideEffectCtx: SideEffectContext,
): Promise<void> {
  // Registry-based hooks only fire on success
  if (!result.isError) {
    const hook = postExecutionHooks.get(name);
    if (hook) {
      try {
        await hook(name, input, result, sideEffectCtx);
      } catch (err) {
        log.error({ err, toolName: name }, "Post-execution hook failed");
      }
    }
  }

  // DoorDash progress tracking fires on both success and failure
  try {
    if (isDoordashCommand(name, input)) {
      updateDoordashProgress(sideEffectCtx.ctx, input, result.isError);
    }
  } catch (err) {
    log.error({ err, toolName: name }, "DoorDash progress update failed");
  }
}
