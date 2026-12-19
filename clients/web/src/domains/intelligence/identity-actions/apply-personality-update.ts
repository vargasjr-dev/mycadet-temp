import { buildPersonalityMessage } from "@/assistant/personality-rewrite";
import { t } from "@/i18n";

import { runIdentityRewrite } from "./run-identity-rewrite";

export interface ApplyPersonalityUpdateOptions {
  assistantId: string;
  /** The five slider values, keyed by axis id (see `PERSONALITY_AXES`). */
  values: Record<string, number>;
  /**
   * The assistant's current name, pinned through the rewrite so the
   * personality change never renames it.
   */
  assistantName?: string;
}

/**
 * Apply the personality on a throwaway side conversation. Resolves `true`
 * once the rewrite turn settled, `false` on any failure; never throws.
 */
export async function applyPersonalityUpdate({
  assistantId,
  values,
  assistantName,
}: ApplyPersonalityUpdateOptions): Promise<boolean> {
  return runIdentityRewrite({
    assistantId,
    content: buildPersonalityMessage(values, undefined, assistantName),
    title: t("applyPersonalityUpdate.conversationTitle", {
      ns: "intelligence",
    }),
    context: "identity_personality_update",
  });
}
