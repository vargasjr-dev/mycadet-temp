import { type ProfilePickerEntry } from "@/assistant/profile-pickers";
import { t } from "@/i18n";
import type { ProfileMap } from "@/assistant/use-sticky-profiles";
import { z } from "zod";

export const AutonomySchema = z.enum(["none", "low", "medium", "high"]);
export type Autonomy = z.infer<typeof AutonomySchema>;
export const AUTONOMY_LEVELS = AutonomySchema.options;

export function modelProfiles(
  profiles: ProfileMap,
  profileOrder: readonly string[],
): ProfilePickerEntry[] {
  return [...new Set([...profileOrder, ...Object.keys(profiles)])].flatMap(
    (name) => (profiles[name] ? [{ name, ...profiles[name] }] : []),
  );
}
export const AUTONOMY_COPY = {
  none: {
    label: "composerConfiguration.autonomy.none.label",
    hint: "composerConfiguration.autonomy.none.hint",
  },
  low: {
    label: "composerConfiguration.autonomy.low.label",
    hint: "composerConfiguration.autonomy.low.hint",
  },
  medium: {
    label: "composerConfiguration.autonomy.medium.label",
    hint: "composerConfiguration.autonomy.medium.hint",
  },
  high: {
    label: "composerConfiguration.autonomy.high.label",
    hint: "composerConfiguration.autonomy.high.hint",
  },
} as const;
export const DEFAULT_FAVORITES = [
  "auto",
  "balanced",
  "quality-optimized",
  "latency-optimized",
  "cost-optimized",
];
const BUILTIN_KEYS: Record<
  string,
  `chat:composerConfiguration.modelProfiles.${"auto" | "balanced" | "quality" | "fast" | "budget"}.hint`
> = {
  auto: "chat:composerConfiguration.modelProfiles.auto.hint",
  balanced: "chat:composerConfiguration.modelProfiles.balanced.hint",
  "quality-optimized": "chat:composerConfiguration.modelProfiles.quality.hint",
  "latency-optimized": "chat:composerConfiguration.modelProfiles.fast.hint",
  "cost-optimized": "chat:composerConfiguration.modelProfiles.budget.hint",
};

export function isBuiltinModelProfile(entry: ProfilePickerEntry): boolean {
  return entry.provider === "cadet" && entry.name in BUILTIN_KEYS;
}

export function modelProfileHint(entry: ProfilePickerEntry): string {
  if (isBuiltinModelProfile(entry)) {
    return t(BUILTIN_KEYS[entry.name]);
  }
  return (
    entry.description ||
    t("chat:composerConfiguration.customHint", {
      model: entry.model ?? entry.label ?? entry.name,
    })
  );
}

/** Selection keeps catalog order; absent and duplicate ids never consume a slot. */
export function favoriteModelProfiles(
  ids: readonly string[],
  profiles: readonly ProfilePickerEntry[],
  selected: string | null,
): ProfilePickerEntry[] {
  const available = new Map(profiles.map((entry) => [entry.name, entry]));
  const order = [...new Set([...DEFAULT_FAVORITES, ...available.keys()])];
  const names = [...new Set([...ids, ...order])]
    .filter((name) => available.has(name))
    .slice(0, 5)
    .sort((left, right) => order.indexOf(left) - order.indexOf(right));
  if (selected && available.has(selected) && !names.includes(selected)) {
    names.splice(Math.min(4, names.length), 1, selected);
  }
  return order.flatMap((name) => {
    const entry = available.get(name);
    return entry && names.includes(name) ? [entry] : [];
  });
}

/** Writes run in user-selection order, including across component remounts. */
const queues = new Map<string, Promise<unknown>>();
export async function serializeComposerWrite<T>(
  key: string,
  write: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(write);
  queues.set(key, next);
  try {
    return await next;
  } finally {
    if (queues.get(key) === next) {
      queues.delete(key);
    }
  }
}
