import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { invalidateConfigCache } from "../config/loader.js";
import {
  completeCustomProfile,
  mergePreservingUnknownKeys,
} from "../config/profile-materialization.js";
import { LLMConfigBase, ProfileEntry } from "../config/schemas/llm.js";
import { getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { isPlainObject } from "../util/object.js";

const log = getLogger("custom-profile-ensure");

export function initializeCustomProfiles(): void {
  try {
    ensureCompleteCustomProfiles(getWorkspaceDir());
  } catch (err) {
    log.warn(
      { err },
      "Custom profile materialization failed — continuing startup",
    );
  }
}

// Materializes partial custom profiles into complete overrides on every boot.
//
// This is a boot ensure pass rather than a workspace migration because
// completion needs the live model catalog: a model-only profile takes the
// provider `completeCustomProfile` implies from the catalog, and migrations
// are frozen self-contained snapshots that may not import it (see
// workspace/migrations/AGENTS.md). Using the live helper keeps this pass and
// the write-path normalization in `commitConfigWrite` identical by
// construction. Running before HTTP starts also covers restored backups and
// manual edits before clients can resolve a partial profile.
//
// Idempotent and write-avoidant: entries that are already complete (and mix
// profiles, managed-source entries, and entries that do not parse as a
// `ProfileEntry`) are left byte-identical; the file is rewritten only when
// at least one entry changed. Unknown keys on an entry survive completion.
// Each materialized profile logs the exact fields it baked so a later
// resolution report can be attributed to baked data vs. resolver semantics.
export function ensureCompleteCustomProfiles(workspaceDir: string): void {
  const configPath = join(workspaceDir, "config.json");
  if (!existsSync(configPath)) {
    return;
  }

  let config: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    if (!isPlainObject(raw)) {
      return;
    }
    config = raw;
  } catch {
    return;
  }

  const llm = readObject(config.llm);
  if (llm === null) {
    return;
  }
  const profiles = readObject(llm.profiles);
  if (profiles === null) {
    return;
  }
  const parsedDefault = LLMConfigBase.safeParse(llm.default ?? {});
  if (!parsedDefault.success) {
    return;
  }

  let changed = false;
  for (const [name, rawEntry] of Object.entries(profiles)) {
    const entry = readObject(rawEntry);
    if (entry === null) {
      continue;
    }
    const merged = completedProfileBody(entry, parsedDefault.data);
    if (merged === null || isDeepStrictEqual(merged, entry)) {
      continue;
    }
    const bakedFields = Object.keys(merged).filter(
      (key) => !(key in entry) || !isDeepStrictEqual(merged[key], entry[key]),
    );
    profiles[name] = merged;
    changed = true;
    log.info(
      { profile: name, bakedFields },
      "Materialized partial custom profile into a complete override",
    );
  }

  if (!changed) {
    return;
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  // The lifecycle call site runs before the first getConfig() of this boot;
  // this guards callers that read config earlier (and future reordering).
  invalidateConfigCache();
}

/**
 * The completion this pass bakes onto a single raw profile body: schema-parse,
 * complete against the workspace's default base, then merge over the original
 * raw entry at every depth so keys the schema doesn't know survive
 * (`safeParse` strips them, top-level and inside nested objects like
 * `contextWindow`). Returns null for a body that does not parse as a
 * `ProfileEntry` (completion never touches it). The BYOK conversion pass
 * normalizes bodies through this same function so its unedited-copy
 * comparisons match what this pass wrote to disk on prior boots.
 */
export function completedProfileBody(
  entry: Record<string, unknown>,
  dflt: LLMConfigBase,
): Record<string, unknown> | null {
  const parsed = ProfileEntry.safeParse(entry);
  if (!parsed.success) {
    return null;
  }
  return mergePreservingUnknownKeys(
    entry,
    completeCustomProfile(dflt, parsed.data),
  );
}

function readObject(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) {
    return null;
  }
  return value;
}
