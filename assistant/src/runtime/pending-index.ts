import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { getDataDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import type { PendingInteraction } from "./pending-interactions.js";

const summary = z.object({
  requestId: z.string(),
  conversationId: z.string().optional(),
  kind: z.string(),
  toolName: z.string().optional(),
  riskLevel: z.string().optional(),
});
export type PendingSummary = z.infer<typeof summary>;

export function summarizePending({
  requestId,
  conversationId,
  kind,
  confirmationDetails,
}: PendingInteraction & { requestId: string }): PendingSummary {
  return {
    requestId,
    conversationId,
    kind,
    toolName: confirmationDetails?.toolName,
    riskLevel: confirmationDetails?.riskLevel,
  };
}

function directory() {
  return join(getDataDir(), "pending-interactions");
}

// Each process publishes only its own public listing. Never serialize
// callbacks, credentials, prompt contents or approval authority.
export function publishPendingIndex(
  entries: Array<PendingInteraction & { requestId: string }>,
) {
  const dir = directory();
  const path = join(dir, process.pid + ".json");
  try {
    if (entries.length === 0) {
      rmSync(path, { force: true });
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, crypto.randomUUID() + ".tmp");
    writeFileSync(tmp, JSON.stringify(entries.map(summarizePending)), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(tmp, path);
  } catch (err) {
    // A diagnostic failure must never interrupt live prompt settlement.
    getLogger("pending-index").warn(
      { err },
      "Could not update pending interaction index",
    );
  }
}

export function listPendingIndex(): PendingSummary[] {
  const dir = directory();
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  return files.flatMap((file) => {
    if (!/^[1-9]\d*\.json$/.test(file)) {
      return [];
    }
    try {
      // Ignore snapshots left by owners killed before normal cleanup.
      process.kill(Number.parseInt(file, 10), 0);
      return summary
        .array()
        .parse(JSON.parse(readFileSync(join(dir, file), "utf8")));
    } catch {
      // A concurrent settlement can remove a file after enumeration.
      return [];
    }
  });
}
