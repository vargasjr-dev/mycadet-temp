import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { captureLogs } from "../../../../__tests__/helpers/capture-logs.js";
import { seedConceptPage } from "../../../../__tests__/helpers/concept-pages.js";
import {
  embeddingConfig,
  useEmbeddingRequests,
} from "../../../../__tests__/helpers/embedding-requests.js";
import {
  queuedJobs,
  useMemoryJobQueue,
} from "../../../../__tests__/helpers/memory-job-queue.js";
import {
  qdrantPointPayloads,
  useMemoryCollection,
} from "../../../../__tests__/helpers/qdrant-requests.js";
import { useMemorySecureKeys } from "../../../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { waitFor } from "../../../../__tests__/helpers/wait-for.js";
import { mockHttp } from "../../../../__tests__/requests-mock.js";
import { AssistantConfigSchema } from "../../../../config/schema.js";
import { enqueueMemoryJob } from "../../../../persistence/jobs-store.js";
import { credentialKey } from "../../../../security/credential-key.js";
import { invalidateCatalogCache } from "../../../../skills/catalog-cache.js";
import { getDataDir, getWorkspaceDir } from "../../../../util/layout.js";
import {
  maybeRebuildConceptCollection,
  maybeReseedCapabilitiesAfterCloudCredential,
  maybeSeedCapabilitySkills,
  rebuildBm25CorpusStatsAndReseedSkills,
} from "./boot-maintenance.js";
import {
  _resetCliCommandStoreForTests,
  getCliCommandCapability,
} from "./cli-command-store.js";
import { _resetMemoryV2QdrantForTests } from "./qdrant.js";
import { _resetSkillStoreForTests, getSkillCapability } from "./skill-store.js";
import {
  _resetCorpusStatsForTests,
  getConceptPageCorpusStats,
} from "./sparse-bm25.js";
const config = (enabled = true, live = false) =>
  AssistantConfigSchema.parse({
    memory: { ...embeddingConfig, v2: { enabled }, v3: { live } },
  });
const writes: string[] = [];
let count = 0;
let unavailable = false;
let rejectSkill = false;
let catalogGate: Promise<void> | undefined;
const warnings: string[] = [];
captureLogs((level, args) => {
  if (level === "warn") {
    warnings.push(args.join(" "));
  }
});
useEmbeddingRequests();
const keys = useMemorySecureKeys();
const apiKey = credentialKey("cadet", "assistant_api_key");
const { openQueue } = useMemoryJobQueue();
const sentinel = join(getDataDir(), ".memory-v2-reembed-required");
const jobs = (type: string) => queuedJobs().filter((j) => j.type === type);
// Reconciliation may enqueue maintenance on a fresh embedding identity.
// Give it an active job so only the catalog barrier adds new ones.
function seedActiveMaintenance(live: boolean) {
  if (live) {
    enqueueMemoryJob("memory_v3_maintain", {});
  }
}
const maintain = () => jobs("memory_v3_maintain");
const reembeds = () => jobs("memory_v2_reembed");
useMemoryCollection({
  collectionExists() {
    if (unavailable) {
      throw new Error("offline");
    }
    return { exists: false };
  },
  count() {
    return { count };
  },
  scroll() {
    return { points: [], next_page_offset: null };
  },
  upsert(_name, body) {
    for (const payload of qdrantPointPayloads(body)) {
      if (payload.slug === "skills/boot-fixture" && rejectSkill) {
        throw new Error("skill upsert failed");
      }
      writes.push(String(payload.slug));
    }
    return { status: "completed" };
  },
});
beforeEach(() => {
  openQueue();
  keys[apiKey] = "test";
  setConfig("memory", embeddingConfig);
  invalidateCatalogCache();
  writes.length = 0;
  warnings.length = 0;
  count = 0;
  unavailable = false;
  rejectSkill = false;
  catalogGate = undefined;
  mockHttp().on("/v1/skills/", async () => {
    await catalogGate;
    return {
      skills: [
        { id: "boot-fixture", name: "Fixture", description: "Check startup" },
      ],
    };
  });
});
afterEach(() => {
  _resetSkillStoreForTests();
  _resetCliCommandStoreForTests();
  _resetCorpusStatsForTests();
  _resetMemoryV2QdrantForTests();
  invalidateCatalogCache();
  rmSync(sentinel, { force: true });
  rmSync(join(getWorkspaceDir(), "memory/concepts/boot.md"), { force: true });
});
for (const live of [false, true]) {
  test(
    "cloud credentials reseed both catalogs, v3 live = " + live,
    async () => {
      seedActiveMaintenance(live);
      await maybeReseedCapabilitiesAfterCloudCredential(config(true, live));
      expect(writes).toContain("skills/boot-fixture");
      expect(writes).toContain("cli-commands/config");
      expect(maintain()).toHaveLength(live ? 2 : 0);
    },
  );
  test(
    "a failed skill write leaves CLI reseeding and maintenance intact, v3 live = " +
      live,
    async () => {
      rejectSkill = true;
      seedActiveMaintenance(live);
      await maybeReseedCapabilitiesAfterCloudCredential(config(true, live));
      expect(writes).toContain("cli-commands/config");
      expect(warnings.join()).toContain("Failed to seed v2 skill entries");
      expect(maintain()).toHaveLength(live ? 2 : 0);
    },
  );
}
test("without a cloud key the reseed is skipped", async () => {
  delete keys[apiKey];
  await maybeReseedCapabilitiesAfterCloudCredential(config(true, true));
  expect(writes).toEqual([]);
  expect(maintain()).toEqual([]);
});
test("the timeout enqueues maintenance before a delayed catalog and again after it finishes", async () => {
  const gate = Promise.withResolvers<void>();
  catalogGate = gate.promise;
  seedActiveMaintenance(true);
  try {
    await maybeReseedCapabilitiesAfterCloudCredential(config(true, true), {
      reseedTimeoutMs: 5,
    });
    expect(maintain()).toHaveLength(2);
    expect(getSkillCapability("boot-fixture")).toBeNull();
  } finally {
    gate.resolve();
  }
  await waitFor(() => maintain().length === 3, { timeoutMs: 5000 });
  expect(getSkillCapability("boot-fixture")).not.toBeNull();
});
test("disabled memory skips boot maintenance", async () => {
  const off = config(false);
  maybeSeedCapabilitySkills(off);
  await maybeReseedCapabilitiesAfterCloudCredential(off);
  await rebuildBm25CorpusStatsAndReseedSkills(off);
  await maybeRebuildConceptCollection(off);
  expect(getConceptPageCorpusStats()).toBeNull();
  expect(writes).toEqual([]);
  expect(queuedJobs()).toEqual([]);
});
test("startup populates skills", async () => {
  maybeSeedCapabilitySkills(config());
  await waitFor(() => !!getSkillCapability("boot-fixture"), {
    timeoutMs: 5000,
  });
});
test("a corpus rebuild counts workspace pages and reseeds both catalogs", async () => {
  seedConceptPage("boot", "Startup notes");
  await rebuildBm25CorpusStatsAndReseedSkills(config());
  expect(getConceptPageCorpusStats()?.totalDocs).toBe(1);
  expect(getSkillCapability("boot-fixture")).not.toBeNull();
  expect(getCliCommandCapability("config")).not.toBeNull();
});
test("a skill failure after the corpus build preserves the CLI cache", async () => {
  rejectSkill = true;
  await rebuildBm25CorpusStatsAndReseedSkills(config());
  expect(getConceptPageCorpusStats()?.totalDocs).toBe(0);
  expect(getCliCommandCapability("config")).not.toBeNull();
  expect(warnings.join()).toContain("skill");
});
for (const pending of [true, false]) {
  test(
    "an interrupted migration clears its sentinel and leaves one reembed, pending = " +
      pending,
    async () => {
      writeFileSync(sentinel, "");
      if (pending) {
        enqueueMemoryJob("memory_v2_reembed", {});
      }
      await maybeRebuildConceptCollection(config());
      expect(reembeds()).toHaveLength(1);
      expect(existsSync(sentinel)).toBe(false);
    },
  );
}
test("an empty collection with pages on disk queues recovery", async () => {
  seedConceptPage("boot", "Startup notes");
  await maybeRebuildConceptCollection(config());
  expect(reembeds()).toHaveLength(1);
});
test("a populated collection needs no recovery", async () => {
  seedConceptPage("boot", "Startup notes");
  count = 8;
  await maybeRebuildConceptCollection(config());
  expect(reembeds()).toEqual([]);
});
test("a fresh workspace needs no recovery", async () => {
  await maybeRebuildConceptCollection(config());
  expect(reembeds()).toEqual([]);
});
test("an unavailable collection logs a warning and startup continues", async () => {
  unavailable = true;
  await maybeRebuildConceptCollection(config());
  expect(warnings.join()).toContain("collection schema check failed");
  expect(reembeds()).toEqual([]);
});
