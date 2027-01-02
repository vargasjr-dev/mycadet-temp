import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getIsContainerized } from "../config/env-registry.js";
import { getConfigReadOnly } from "../config/loader.js";
import type { ChannelCapabilities } from "../daemon/conversation-assembly-types.js";
import { resolveTrustClass } from "../daemon/trust-context.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { derivePersonaTrustFlags } from "../runtime/trust-class.js";
import type { OnboardingContext } from "../types/onboarding-context.js";
import { resolveBundledDir } from "../util/bundled-asset.js";
import { getWorkspaceDir, getWorkspacePromptPath } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { stripCommentLines } from "../util/strip-comment-lines.js";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "./cache-boundary.js";
import { resolveDelegateIndependentTasks } from "./delegation-gate.js";
import { resolveGuardianPersona, resolveUserSlug } from "./persona-resolver.js";
import { interpolateVariables, renderWorkspaceSections } from "./sections.js";
import { isTemplateContent } from "./template-detection.js";

const log = getLogger("system-prompt");

const PROMPT_FILES = ["IDENTITY.md", "SOUL.md"] as const;

export function ensurePromptFiles(): void {
  const templatesDir = resolveBundledDir(
    import.meta.dirname ?? __dirname,
    "templates",
    "templates",
  );

  for (const file of PROMPT_FILES) {
    const dest = getWorkspacePromptPath(file);
    if (existsSync(dest)) {
      continue;
    }

    const src = join(templatesDir, file);
    try {
      if (!existsSync(src)) {
        log.warn({ src }, "Prompt template not found, skipping");
        continue;
      }
      copyFileSync(src, dest);
      log.info({ file, dest }, "Created prompt file from template");
    } catch (err) {
      log.warn({ err, file }, "Failed to create prompt file from template");
    }
  }

  // Seed HEARTBEAT.md — always created if missing so the heartbeat service
  // has a meaningful checklist from the start.  Kept out of PROMPT_FILES
  // because it's operational, not identity context.
  const heartbeatDest = getWorkspacePromptPath("HEARTBEAT.md");
  if (!existsSync(heartbeatDest)) {
    const heartbeatSrc = join(templatesDir, "HEARTBEAT.md");
    try {
      if (existsSync(heartbeatSrc)) {
        copyFileSync(heartbeatSrc, heartbeatDest);
        log.info(
          { file: "HEARTBEAT.md", dest: heartbeatDest },
          "Created HEARTBEAT.md from template",
        );
      }
    } catch (err) {
      log.warn(
        { err, file: "HEARTBEAT.md" },
        "Failed to create HEARTBEAT.md from template",
      );
    }
  }

  // The `remember` tool handles scratchpad-style memory writes directly to the graph.

  // Seed users/default.md persona template
  try {
    const usersDir = join(getWorkspaceDir(), "users");
    mkdirSync(usersDir, { recursive: true });
    const defaultPersonaSrc = join(templatesDir, "users", "default.md");
    const defaultPersonaDest = join(usersDir, "default.md");
    if (!existsSync(defaultPersonaDest) && existsSync(defaultPersonaSrc)) {
      copyFileSync(defaultPersonaSrc, defaultPersonaDest);
      log.info(
        { file: "users/default.md", dest: defaultPersonaDest },
        "Created default persona file from template",
      );
    }
  } catch (err) {
    log.warn(
      { err, file: "users/default.md" },
      "Failed to create default persona file from template",
    );
  }
}

/**
 * Explicit prompt-build override for builds that run outside the
 * inbound-turn pipeline (agent wakes). Each field, when present, takes
 * precedence over the corresponding derivation in {@link buildSystemPrompt}.
 * Prompt-build selection only — trust class and approval semantics are
 * unaffected.
 */
export interface SystemPromptPersonaOverride {
  /** Renders `users/<slug>.md` as the user persona section. */
  userSlug?: string;
  /** Renders `channels/<slug>.md` as the channel persona section. */
  channelSlug?: string;
  /**
   * Pins the `hasNoClient` flag for the prompt build, taking precedence over
   * the top-level `BuildSystemPromptOptions.hasNoClient` (which mirrors the
   * conversation's live client state). No system-prompt section branches on
   * `hasNoClient`, so this pin does not affect prompt output; it is retained
   * so fork-based memory retrospectives can thread the source conversation's
   * live-turn value (`false` for interactive interfaces, `true` for
   * channel-routed sources) through the build without depending on the fork's
   * clientless hydration default.
   */
  hasNoClient?: boolean;
}

export interface BuildSystemPromptOptions extends Partial<OnboardingContext> {
  hasNoClient?: boolean;
  excludeCustomPrefix?: boolean;
  trustContext?: TrustContext;
  channelCapabilities?: ChannelCapabilities;
  assistantEmoji?: string;
  /**
   * Explicit persona/channel slugs, taking precedence over the
   * trust-context-derived `userSlug` and capabilities-derived `channelSlug`.
   * Used by fork-based memory retrospectives so the fork's prompt renders the
   * SOURCE conversation's persona sections (review quality + byte-parity with
   * the source's cached system-prompt prefix) even though the wake itself
   * carries an internal guardian trust context with no requester identity.
   */
  personaOverride?: SystemPromptPersonaOverride;
  conversationId?: string;
  /**
   * Whether the turn this prompt serves can actually spawn subagents, one of
   * the two inputs to the parallel-delegation section's gate (the other is
   * whether the turn is channel-delivered, read from `channelCapabilities`).
   * Absent means no, so a prompt built outside a turn (a side-chain, a
   * one-shot generator) never carries guidance it cannot act on.
   *
   * The live turn answers it from its resolved tool surface via
   * `canSpawnSubagentsForTurn` (workspace `tools.exclude`, a wire-scoped
   * background run's `allowedTools`, tools disabled, a read-only subagent
   * pass), rather than from a caller's assumption.
   */
  canSpawnSubagents?: boolean;
  /**
   * The delegation section's rendered state, replacing the derivation from
   * `canSpawnSubagents` and `channelCapabilities` when set. A fork wake
   * replaying its source conversation's recorded surface passes the state
   * the source's live turn rendered (`ConversationToolSurface`), so the
   * fork's system prompt matches the source's byte for byte even though the
   * wake's own scope cannot spawn; a spawn is still rejected at execution.
   */
  delegateIndependentTasks?: boolean;
}

/**
 * Build the system prompt by rendering `BUNDLED_SYSTEM_SECTIONS` (with
 * workspace overrides per section).  Per-section behaviour lives in
 * `system-sections.ts`; the renderer in `sections.ts` handles
 * frontmatter `enabled:` predicates, `{{variable}}` interpolation,
 * file-backed bodies, and runtime-computed transforms.
 */
export function buildSystemPrompt(options?: BuildSystemPromptOptions): string {
  // Slugs used by the persona sections (`10-user-persona`,
  // `11-channel-persona`).  `userSlug` is the
  // raw slug derived from the caller's trust context (falling back to
  // the guardian's contact, then to "default" when nothing resolves);
  // `users/<slug>.md → users/default.md` fallback lives in the
  // section's `workspacePath` array.  `channelSlug` is the channel
  // identifier from `channelCapabilities`, defaulting to "cadet".
  // An explicit `personaOverride` slug wins over either derivation.
  const userSlug =
    options?.personaOverride?.userSlug ??
    resolveUserSlug(options?.trustContext) ??
    "default";
  const channelSlug =
    options?.personaOverride?.channelSlug ??
    options?.channelCapabilities?.channel ??
    "cadet";
  // The override's `hasNoClient` pin wins over the conversation-derived
  // top-level option (see the interface doc); placed after the `...options`
  // spread below so it overrides the spread-in value.
  const hasNoClient =
    options?.personaOverride?.hasNoClient ?? options?.hasNoClient;

  // Trust flags for the current actor, lifted onto the render context so
  // persona sections — notably `users/default.md`, the persona rendered for
  // non-guardian actors — can gate privacy guardrails on who is being spoken
  // to. Unresolved actors get the unknown trust class.
  const { trustClass, isGuardian, isTrustedContact, isStranger } =
    derivePersonaTrustFlags(resolveTrustClass(options?.trustContext));

  // Section render context.  Workspace section frontmatter `enabled:`
  // predicates, `{{key}}` / `{{#flag}}...{{/flag}}` body interpolation,
  // and `{{key}}` paths inside `workspacePath` all resolve against this
  // map, so anything the renderer needs to see (runtime gates, slugs,
  // paths) must be lifted onto `ctx` rather than branched on at the
  // call site.  Mustache section tags `{{#flag}}` / `{{^flag}}` coerce
  // `ctx[flag]` to boolean via `Boolean(...)`, so options that are
  // undefined (caller didn't pass them) behave identically to false —
  // no explicit normalization needed; `...options` is enough.
  const ctx = {
    ...options,
    ...identityValues(options),
    hasNoClient,
    // The delegation section's gate, or the rendered state a replaying wake
    // carries from its source (see `resolveDelegateIndependentTasks`).
    delegateIndependentTasks:
      options?.delegateIndependentTasks ??
      resolveDelegateIndependentTasks(options),
    isContainerized: getIsContainerized(),
    workspaceDir: getWorkspaceDir(),
    userSlug,
    channelSlug,
    trustClass,
    isGuardian,
    isTrustedContact,
    isStranger,
  };

  // Every system-prompt block flows through the bundled section
  // pipeline — including runtime-computed entries like
  // `14-connected-services` whose body is derived from live OAuth
  // caches.  Sections render grouped into cache blocks (split at the
  // section carrying a cache-breakpoint declaration — by default
  // `11-channel-persona`); the blocks are joined with the
  // `SYSTEM_PROMPT_CACHE_BOUNDARY` marker, which the Anthropic provider
  // splits into independently cached system blocks and other providers
  // strip.  Empty blocks are dropped so the marker never dangles at
  // either end of the prompt.
  return renderWorkspaceSections(ctx)
    .map((block) => block.join("\n\n"))
    .filter((block) => block.length > 0)
    .join(SYSTEM_PROMPT_CACHE_BOUNDARY);
}

// Re-export from shared util so existing importers don't break.

export function readPromptFile(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }

  try {
    const content = stripCommentLines(readFileSync(path, "utf-8"));
    if (content.length === 0) {
      return null;
    }
    log.debug({ path }, "Loaded prompt file");
    return content;
  } catch (err) {
    log.warn({ err, path }, "Failed to read prompt file");
    return null;
  }
}

function identityValues(options?: BuildSystemPromptOptions) {
  const identity = getConfigReadOnly().identity;
  return {
    assistantName: identity?.name ?? options?.assistantName?.trim() ?? "",
    assistantEmoji: identity?.emoji ?? options?.assistantEmoji?.trim() ?? "",
  };
}

// Out-of-turn callers read workspace files without the section renderer.
// Keep the default greeting out of memory and notification prompts.
export function readCorePrompt(file: (typeof PROMPT_FILES)[number]) {
  const content = readPromptFile(getWorkspacePromptPath(file));
  if (!content || file === "SOUL.md") {
    return content;
  }
  const identity = identityValues();
  if (!identity.assistantName && isTemplateContent(content, file)) {
    return null;
  }
  return interpolateVariables(content, identity);
}

/**
 * Reads the core identity/personality prompt files (SOUL.md, IDENTITY.md)
 * and concatenates whichever exist, plus the guardian's user persona when
 * one is resolvable. Returns null if none are present.
 *
 * Used by subsystems (memory extraction, notification decisions) that run
 * outside the per-turn pipeline and want
 * the assistant's "view of themselves and their guardian" without a trust
 * context. The guardian persona fold is what callers used to do manually
 * by passing `userPersona: resolveGuardianPersona()` — folding it in here
 * removes the duplicated dance at every call site.
 */
export function buildCoreIdentityContext(): string | null {
  const parts: string[] = [];
  for (const file of PROMPT_FILES) {
    const content = readCorePrompt(file);
    if (!content) {
      continue;
    }
    parts.push(content);
  }
  const guardianPersona = resolveGuardianPersona();
  if (guardianPersona) {
    parts.push(guardianPersona);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}
