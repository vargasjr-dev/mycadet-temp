import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import {
  qdrantFilterValues,
  useMemoryCollection,
} from "../../../../../__tests__/helpers/qdrant-requests.js";
import { setConfig } from "../../../../../__tests__/helpers/set-config.js";
import { DEFAULT_CONFIG } from "../../../../../config/defaults.js";
import { AssistantConfig } from "../../../../../config/schema.js";
import { getMemoryDb } from "../../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../../persistence/db-init.js";
import {
  claimMemoryJobs,
  type MemoryJob,
  type MemoryJobType,
} from "../../../../../persistence/jobs-store.js";
import { memoryJobs } from "../../../../../persistence/schema/memory-core.js";
import { embedPkbFileJob, enqueuePkbIndexJob } from "./embed-pkb-file.js";

const root = mkdtempSync(join(tmpdir(), "embed-pkb-"));
const note = join(root, "note.md");
writeFileSync(note, "A note");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const scannedPaths: string[] = [];
useMemoryCollection({
  scroll(_name, body) {
    scannedPaths.push(qdrantFilterValues(body).path!);
    return { points: [], next_page_offset: null };
  },
});

const TEST_CONFIG: AssistantConfig = DEFAULT_CONFIG;

function makeJob(payload: Record<string, unknown>): MemoryJob {
  return {
    id: "job-1",
    type: "embed_pkb_file",
    payload,
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe("embedPkbFileJob", () => {
  beforeAll(async () => {
    await initializeDb();
  });

  beforeEach(() => {
    scannedPaths.length = 0;
    setConfig("memory", { enabled: false });
    const db = getMemoryDb()!;
    db.delete(memoryJobs).run();
  });

  test("scans the requested file before reporting disabled embeddings", async () => {
    await expect(
      embedPkbFileJob(
        makeJob({
          pkbRoot: root,
          absPath: note,
        }),
        TEST_CONFIG,
      ),
    ).rejects.toThrow("memory.disabled");

    expect(scannedPaths).toHaveLength(1);
    expect(scannedPaths[0]).toBe("note.md");
  });

  test("skips when pkbRoot is missing", async () => {
    await embedPkbFileJob(makeJob({ absPath: note }), TEST_CONFIG);
    expect(scannedPaths).toHaveLength(0);
  });

  test("skips when absPath is missing", async () => {
    await embedPkbFileJob(makeJob({ pkbRoot: root }), TEST_CONFIG);
    expect(scannedPaths).toHaveLength(0);
  });

  test("processes a legacy payload that still carries a memoryScopeId key", async () => {
    // Rows enqueued before scope removal persist in the job queue with the
    // extra key; the handler reads only pkbRoot/absPath and must not skip.
    await expect(
      embedPkbFileJob(
        makeJob({
          pkbRoot: root,
          absPath: note,
          memoryScopeId: "legacy-scope",
        }),
        TEST_CONFIG,
      ),
    ).rejects.toThrow("memory.disabled");

    expect(scannedPaths).toHaveLength(1);
    expect(scannedPaths[0]).toBe("note.md");
  });
});

describe("enqueuePkbIndexJob", () => {
  beforeAll(async () => {
    await initializeDb();
  });

  beforeEach(() => {
    scannedPaths.length = 0;
    setConfig("memory", { v2: { enabled: false } });
    const db = getMemoryDb()!;
    db.delete(memoryJobs).run();
  });

  test("does not enqueue when memory v2 is enabled", () => {
    setConfig("memory", { v2: { enabled: true } });

    const id = enqueuePkbIndexJob({
      pkbRoot: root,
      absPath: note,
    });

    expect(id).toBe("");
    expect(claimMemoryJobs({ slowLlm: 10, fast: 10, embed: 10 })).toHaveLength(
      0,
    );
  });

  test("enqueues a pending embed_pkb_file job with payload", () => {
    const id = enqueuePkbIndexJob({
      pkbRoot: root,
      absPath: note,
    });
    expect(id).toBeTruthy();

    const claimed = claimMemoryJobs({ slowLlm: 10, fast: 10, embed: 10 });
    expect(claimed).toHaveLength(1);
    const [job] = claimed;
    const expectedType: MemoryJobType = "embed_pkb_file";
    expect(job.type).toBe(expectedType);
    expect(job.payload).toEqual({
      pkbRoot: root,
      absPath: note,
    });
  });

  test("dispatching the queued job scans its relative path", async () => {
    enqueuePkbIndexJob({
      pkbRoot: root,
      absPath: note,
    });

    const claimed = claimMemoryJobs({ slowLlm: 10, fast: 10, embed: 10 });
    expect(claimed).toHaveLength(1);
    const [job] = claimed;
    expect(job.type).toBe("embed_pkb_file");

    setConfig("memory", { enabled: false });
    await expect(embedPkbFileJob(job, TEST_CONFIG)).rejects.toThrow(
      "memory.disabled",
    );
    expect(scannedPaths).toHaveLength(1);
    expect(scannedPaths[0]).toBe("note.md");
  });
});
