import type { MemoryTier } from "@/domains/intelligence/memory-graph/get-memory-stats";
import { t } from "@/i18n";

/**
 * Seeds the upgrade chat on a **v2** assistant.
 *
 * Names the skill it will most likely want, then gets out of the way. The
 * pointer is worth handing over, but it stays a pointer: both migration skills
 * carry `avoid-when` rules, so an empty or near-empty corpus can end up
 * somewhere else entirely, and the assistant is the one that can count its
 * pages and read those rules. "Work out what my corpus actually needs" is what
 * lets it deviate; "follow it exactly" is what keeps it honest once it picks.
 */
export function memoryV2UpgradePrompt(): string {
  return t("memoryUnavailable.prompts.v2", { ns: "intelligence" });
}

/**
 * Seeds the upgrade chat on a **v1** assistant, whose memory lives in the
 * legacy PKB graph with no concept pages at all.
 *
 * Names both skills and their order, because that order is real and not
 * obvious: the v2 migration backfills `memory/concepts/` from `pkb/` and the
 * buffer, and the v3 migration reforms the result, so reaching for v3 first
 * meets its empty-corpus guard. Hedged for the same reason as the v2 seed, and
 * one case in particular: a v1 assistant that never wrote a PKB entry has
 * nothing for either skill to migrate, and the whole job collapses to a config
 * change. Stated as a mandate, this seed would describe a sequence that cannot
 * run.
 */
export function memoryV1UpgradePrompt(): string {
  return t("memoryUnavailable.prompts.v1", { ns: "intelligence" });
}

/**
 * Seeds the turn-memory-back-on chat. There is no user-facing Memory toggle
 * (the Developer page's Memory tab was retired), so the assistant is the only
 * way to flip `memory.enabled`, not a fallback for one.
 */
export function memoryEnablePrompt(): string {
  return t("memoryUnavailable.prompts.enable", { ns: "intelligence" });
}

/** Which way out this surface offers, if any. */
export type MemoryUnavailableAction = "upgrade" | "settings" | "retry" | "none";

export interface MemoryUnavailableCopy {
  title: string;
  detail: string;
  action: MemoryUnavailableAction;
  /**
   * Seed for the chat this state's CTA opens, where it opens one. Carried on
   * the copy rather than chosen by the component: which seed is correct is a
   * property of the tier (a v2 corpus gets reformed, a v1 one gets backfilled),
   * and that decision belongs next to the tier's other copy.
   */
  prompt?: string;
}

/**
 * Shown when `GET /memory/stats` fails outright (transport error or 5xx, after
 * React Query exhausts its retries).
 *
 * Deliberately NOT the unknown-tier copy. A failed status read is not evidence
 * about the tier: the assistant may be perfectly current and momentarily
 * unreachable, so telling its owner to go update it diagnoses a problem they
 * do not have. This surface exists to stop naming fixes that may not apply,
 * and a request that never landed is the case where we know least of all. Say
 * the read failed, and offer the only action that can help.
 */
export function memoryStatusErrorCopy(): MemoryUnavailableCopy {
  return {
    title: t("memoryUnavailable.statusError.title", { ns: "intelligence" }),
    detail: t("memoryUnavailable.statusError.detail", { ns: "intelligence" }),
    action: "retry",
  };
}

export function describeMemoryUnavailable(
  tier: MemoryTier | undefined,
): MemoryUnavailableCopy {
  if (tier === "off") {
    return {
      title: t("memoryUnavailable.off.title", { ns: "intelligence" }),
      detail: t("memoryUnavailable.off.detail", { ns: "intelligence" }),
      action: "settings",
      prompt: memoryEnablePrompt(),
    };
  }
  if (tier === "v1" || tier === "v2") {
    return {
      title: t("memoryUnavailable.legacy.title", { ns: "intelligence" }),
      detail: t("memoryUnavailable.legacy.detail", { ns: "intelligence" }),
      action: "upgrade",
      prompt: tier === "v1" ? memoryV1UpgradePrompt() : memoryV2UpgradePrompt(),
    };
  }
  return {
    title: t("memoryUnavailable.unknown.title", { ns: "intelligence" }),
    detail: t("memoryUnavailable.unknown.detail", { ns: "intelligence" }),
    action: "none",
  };
}
