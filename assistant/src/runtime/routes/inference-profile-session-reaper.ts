/**
 * Inference profile session reaper.
 *
 * Periodically scans the `conversations` table for rows whose
 * session-backed inference profile has expired (`inference_profile_expires_at`
 * is in the past) and clears them.  For each cleared session a
 * `conversation_inference_profile_updated` event is published so connected
 * clients receive an immediate update without polling.
 *
 * The reaper runs every 30 seconds.
 */

import type { StopTask } from "@mycadet/shared/lifecycle";

import { findConversation } from "../../daemon/conversation-registry.js";
import { startPeriodicSweep } from "../../daemon/periodic-sweep.js";
import { clearExpiredInferenceProfiles } from "../../persistence/conversation-crud.js";
import { canRunDatabaseStartupTasks } from "../../persistence/db-startup.js";
import { getLogger } from "../../util/logger.js";
import { publishConversationInferenceProfileChanged } from "../sync/resource-sync-events.js";

const log = getLogger("inference-profile-session-reaper");

/** Interval at which the reaper runs (30 seconds). */
const REAPER_INTERVAL_MS = 30_000;

/**
 * Tick the inference profile session reaper once.
 *
 * Clears all conversations whose session-backed inference profile has expired
 * and emits a `conversation_inference_profile_updated` event for each one.
 * Exported for direct use in tests.
 */
export function tickInferenceProfileReaper(): void {
  const now = Date.now();
  const cleared = clearExpiredInferenceProfiles(now);
  for (const { conversationId } of cleared) {
    findConversation(conversationId)?.applyInferenceProfileState({
      profile: null,
      sessionId: null,
      expiresAt: null,
    });
    publishConversationInferenceProfileChanged({
      conversationId,
      profile: null,
      sessionId: null,
      expiresAt: null,
    });
  }
  if (cleared.length > 0) {
    log.info(
      { count: cleared.length },
      "Inference profile session reaper: cleared expired sessions",
    );
  }
}

export function startInferenceProfileSessionReaper(): StopTask | void {
  if (!canRunDatabaseStartupTasks()) {
    return;
  }
  return startPeriodicSweep(REAPER_INTERVAL_MS, tickInferenceProfileReaper);
}
