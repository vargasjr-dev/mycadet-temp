import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  queuedJobs,
  useMemoryJobQueue,
} from "../../../../__tests__/helpers/memory-job-queue.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { AssistantConfigSchema } from "../../../../config/schema.js";
import { getMemoryDb } from "../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../persistence/db-init.js";
import {
  memoryGraphNodeEdits,
  memoryGraphNodes,
} from "../../../../persistence/schema/memory-graph.js";
import { getNode } from "./store.js";
import {
  handleDeleteMemory,
  handleListMemory,
  handleRemember,
  handleUpdateMemory,
} from "./tool-handlers.js";

const { openQueue } = useMemoryJobQueue();

beforeAll(async () => {
  await initializeDb();
});
function seedNodes(nodes: Array<typeof memoryGraphNodes.$inferInsert>) {
  getMemoryDb()!.insert(memoryGraphNodes).values(nodes).run();
}
function edits() {
  return getMemoryDb()!.select().from(memoryGraphNodeEdits).all();
}
let tmpWorkspace: string;
let previousWorkspaceEnv: string | undefined;

// ── Config helpers ─────────────────────────────────────────────────────────────
const configV2On = AssistantConfigSchema.parse({
  memory: { v2: { enabled: true } },
});

const configV2Off = AssistantConfigSchema.parse({
  memory: { v2: { enabled: false } },
});

// v3-live with the v2 flag off — the concept-page substrate is active, so the
// handlers must work exactly as they do under v2.
const configV3Only = AssistantConfigSchema.parse({
  memory: { v2: { enabled: false }, v3: { live: true } },
});

function node(
  id: string,
  content: string,
  overrides: Partial<typeof memoryGraphNodes.$inferInsert> = {},
) {
  return {
    id,
    content,
    type: "semantic",
    fidelity: "vivid" as const,
    lastAccessed: Date.now(),
    lastConsolidated: Date.now(),
    lastReinforced: Date.now(),
    emotionalCharge: JSON.stringify({
      valence: 0,
      intensity: 0.3,
      decayCurve: "linear",
      decayRate: 0.05,
      originalIntensity: 0.3,
    }),
    confidence: 0.8,
    significance: 0.5,
    created: Date.now(),
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("handleDeleteMemory", () => {
  beforeEach(() => {
    getMemoryDb()!.delete(memoryGraphNodes).run();
  });

  test("returns error when content is empty", () => {
    const result = handleDeleteMemory({ content: "  " }, configV2On);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/required/);
  });

  test("returns error when concept-page memory is inactive", () => {
    const result = handleDeleteMemory({ content: "foo" }, configV2Off);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/concept-page memory/);
  });

  test("passes the gate when v3 is live with the v2 flag off", () => {
    seedNodes([node("1", "User prefers TypeScript")]);
    const result = handleDeleteMemory(
      { content: "User prefers TypeScript" },
      configV3Only,
    );
    expect(result.success).toBe(true);
    expect(getNode("1")?.fidelity).toBe("gone");
  });

  test("returns error when no node matches", () => {
    seedNodes([node("1", "Something else entirely")]);
    const result = handleDeleteMemory({ content: "TypeScript" }, configV2On);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/No memory found/);
  });

  test("deletes exact-match node", () => {
    seedNodes([node("1", "User prefers TypeScript")]);
    const result = handleDeleteMemory(
      { content: "User prefers TypeScript" },
      configV2On,
    );
    expect(result.success).toBe(true);
    expect(getNode("1")?.fidelity).toBe("gone");
    expect(result.message).toMatch(/Deleted/);
  });

  test("exact match takes priority over substring match", () => {
    seedNodes([
      node("1", "User prefers TypeScript"),
      node("2", "User prefers TypeScript over JavaScript"),
    ]);
    const result = handleDeleteMemory(
      { content: "User prefers TypeScript" },
      configV2On,
    );
    expect(result.success).toBe(true);
    expect(getNode("1")?.fidelity).toBe("gone");
  });

  test("returns error when multiple nodes match", () => {
    seedNodes([
      node("1", "User likes TypeScript"),
      node("2", "User uses TypeScript at work"),
    ]);
    const result = handleDeleteMemory({ content: "TypeScript" }, configV2On);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Multiple memories match/);
    expect(getMemoryDb()!.select().from(memoryGraphNodes).all()).toHaveLength(
      2,
    );
  });
});

describe("handleUpdateMemory", () => {
  beforeEach(() => {
    getMemoryDb()!.delete(memoryGraphNodes).run();
  });

  test("returns error when inputs are missing", () => {
    const result = handleUpdateMemory(
      { old_content: "", new_content: "new" },
      "cli",
      configV2On,
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/required/);
  });

  test("returns error when concept-page memory is inactive", () => {
    const result = handleUpdateMemory(
      { old_content: "old", new_content: "new" },
      "cli",
      configV2Off,
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/concept-page memory/);
  });

  test("returns error when no node matches old_content", () => {
    seedNodes([node("1", "Something else")]);
    const result = handleUpdateMemory(
      { old_content: "TypeScript", new_content: "JavaScript" },
      "cli",
      configV2On,
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/No memory found/);
  });

  test("updates matching node and re-embeds", () => {
    seedNodes([node("1", "User prefers TypeScript")]);
    const result = handleUpdateMemory(
      {
        old_content: "User prefers TypeScript",
        new_content: "User prefers TypeScript and Bun",
      },
      "cli",
      configV2On,
    );
    expect(result.success).toBe(true);
    expect(edits()).toMatchObject([
      {
        nodeId: "1",
        previousContent: "User prefers TypeScript",
        newContent: "User prefers TypeScript and Bun",
      },
    ]);
    expect(getNode("1")).toMatchObject({
      content: "User prefers TypeScript and Bun",
    });
    expect(queuedJobs()).toContainEqual(
      expect.objectContaining({
        type: "embed_graph_node",
        payload: { nodeId: "1" },
      }),
    );
  });

  test("returns error when multiple nodes match", () => {
    seedNodes([
      node("1", "User likes TypeScript"),
      node("2", "User uses TypeScript daily"),
    ]);
    const result = handleUpdateMemory(
      { old_content: "TypeScript", new_content: "Rust" },
      "cli",
      configV2On,
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Multiple memories match/);
    expect(edits()).toEqual([]);
  });

  test("returns error when new_content already exists on another node", () => {
    seedNodes([
      node("1", "User prefers TypeScript"),
      node("2", "User prefers Rust"),
    ]);
    const result = handleUpdateMemory(
      {
        old_content: "User prefers TypeScript",
        new_content: "User prefers Rust",
      },
      "cli",
      configV2On,
    );
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/already exists/);
    expect(edits()).toEqual([]);
  });
});

describe("handleListMemory", () => {
  beforeEach(() => {
    getMemoryDb()!.delete(memoryGraphNodes).run();
  });

  test("returns empty when concept-page memory is inactive", () => {
    const result = handleListMemory({}, configV2Off);
    expect(result.success).toBe(false);
    expect(result.nodes).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  test("passes the gate when v3 is live with the v2 flag off", () => {
    seedNodes([node("1", "User prefers TypeScript")]);
    const result = handleListMemory({}, configV3Only);
    expect(result.success).toBe(true);
    expect(result.nodes).toHaveLength(1);
  });

  test("returns all active nodes", () => {
    seedNodes([
      node("1", "User prefers TypeScript"),
      node("2", "User works at Acme Corp"),
    ]);
    const result = handleListMemory({}, configV2On);
    expect(result.success).toBe(true);
    expect(result.nodes).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.nodes.map((n) => n.id).sort()).toEqual(["1", "2"]);
  });

  test("filters by search substring (case-insensitive)", () => {
    seedNodes([
      node("1", "User prefers TypeScript"),
      node("2", "User works at Acme Corp"),
      node("3", "The sky is typescript-blue"),
    ]);
    const result = handleListMemory({ search: "typescript" }, configV2On);
    expect(result.success).toBe(true);
    expect(result.nodes).toHaveLength(2);
    expect(result.nodes.map((n) => n.id).sort()).toEqual(["1", "3"]);
  });

  test("returns no results when search matches nothing", () => {
    seedNodes([node("1", "User prefers TypeScript")]);
    const result = handleListMemory({ search: "Python" }, configV2On);
    expect(result.success).toBe(true);
    expect(result.nodes).toHaveLength(0);
    expect(result.total).toBe(0);
  });

  test("respects limit", () => {
    seedNodes(
      Array.from({ length: 10 }, (_, i) => node(String(i), `Memory ${i}`)),
    );
    const result = handleListMemory({ limit: 3 }, configV2On);
    expect(result.nodes).toHaveLength(3);
    expect(result.total).toBe(3);
  });

  test("search is exhaustive — finds matches beyond position 500 in the full set", () => {
    // Simulate 502 nodes where the matching one is at position 501 (would be
    // missed if we capped the DB fetch at 500 before filtering in memory).
    const bulk = Array.from({ length: 501 }, (_, i) =>
      node(String(i), `Bulk memory ${i}`),
    );
    const late = node("late", "User speaks Kinyarwanda", { significance: 0.1 });
    seedNodes([...bulk, late]);
    const result = handleListMemory({ search: "kinyarwanda" }, configV2On);
    expect(result.success).toBe(true);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]!.id).toBe("late");
  });

  test("includes required fields on each node", () => {
    seedNodes([
      node("42", "Test content", { type: "episodic", fidelity: "clear" }),
    ]);
    const result = handleListMemory({}, configV2On);
    const n = result.nodes[0]!;
    expect(n.id).toBe("42");
    expect(n.content).toBe("Test content");
    expect(n.type).toBe("episodic");
    expect(n.fidelity).toBe("clear");
    expect(typeof n.created).toBe("number");
  });
});

/**
 * Tests for `handleRemember` writing to the concept-page memory buffer.
 *
 * Every remember write lands in `memory/buffer.md` + the daily archive —
 * the concept-page substrate's intake — regardless of which injection
 * engine (v2 or v3) is live. The PKB tree is never touched.
 */
const { applyNestedDefaults } = await import("../../../../config/loader.js");
describe("handleRemember", () => {
  beforeAll(() => {
    tmpWorkspace = mkdtempSync(join(tmpdir(), "handle-remember-v2-test-"));
    previousWorkspaceEnv = process.env.CADET_WORKSPACE_DIR;
    process.env.CADET_WORKSPACE_DIR = tmpWorkspace;
  });

  afterAll(() => {
    if (previousWorkspaceEnv === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = previousWorkspaceEnv;
    }
    rmSync(tmpWorkspace, { recursive: true, force: true });
  });

  const CONFIG = applyNestedDefaults({});
  const CONFIG_MEMORY_OFF = {
    ...CONFIG,
    memory: { ...CONFIG.memory, enabled: false },
  };
  const CONFIG_V2_OFF = {
    ...CONFIG,
    memory: { ...CONFIG.memory, v2: { ...CONFIG.memory.v2, enabled: false } },
  };

  beforeEach(() => {
    openQueue();
    setConfig("memory", {
      enabled: true,
      v2: { enabled: false },
      v3: { live: false },
    });
    // Reset to a clean workspace for each test so file existence assertions
    // don't depend on prior-test side effects.
    rmSync(join(tmpWorkspace, "pkb"), { recursive: true, force: true });
    rmSync(join(tmpWorkspace, "memory"), { recursive: true, force: true });
  });

  function todaysArchiveBasename(now: Date = new Date()): string {
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}.md`;
  }

  describe("handleRemember — memory.v2.enabled on", () => {
    test("does not write when global memory is disabled", () => {
      const result = handleRemember(
        { content: "do not save this" },
        "conv-memory-off",
        CONFIG_MEMORY_OFF,
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain("Memory is disabled");
      expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
      expect(existsSync(join(tmpWorkspace, "pkb", "buffer.md"))).toBe(false);
      expect(
        queuedJobs().filter((job) => job.type === "embed_pkb_file"),
      ).toEqual([]);
    });

    test("writes to memory/buffer.md and memory/archive/<today>.md", () => {
      const result = handleRemember(
        { content: "Alice prefers VS Code over Vim" },
        "conv-test-1",
        CONFIG,
      );

      expect(result.success).toBe(true);

      const memoryDir = join(tmpWorkspace, "memory");
      const bufferPath = join(memoryDir, "buffer.md");
      const archivePath = join(memoryDir, "archive", todaysArchiveBasename());

      const buffer = readFileSync(bufferPath, "utf-8");
      expect(buffer).toContain("Alice prefers VS Code over Vim");

      const archive = readFileSync(archivePath, "utf-8");
      expect(archive).toContain("Alice prefers VS Code over Vim");

      // v2 must NOT touch the PKB tree.
      expect(existsSync(join(tmpWorkspace, "pkb"))).toBe(false);
    });

    test("does not enqueue any PKB re-index jobs", () => {
      const result = handleRemember(
        { content: "Bob lives in Austin" },
        "conv-test-2",
        CONFIG,
      );

      expect(result.success).toBe(true);
      expect(
        queuedJobs().filter((job) => job.type === "embed_pkb_file"),
      ).toEqual([]);
    });

    test("seeds the daily archive header on first write", () => {
      handleRemember(
        { content: "First entry of the day" },
        "conv-test-3",
        CONFIG,
      );

      const archivePath = join(
        tmpWorkspace,
        "memory",
        "archive",
        todaysArchiveBasename(),
      );
      const archive = readFileSync(archivePath, "utf-8");
      // Header is "# <Mon> <D>, <YYYY>" — assert just the prefix to avoid
      // hard-coding the locale-formatted month name in the test.
      expect(archive.startsWith("# ")).toBe(true);
      expect(archive).toContain("First entry of the day");
    });

    test("appends multiple entries to the same buffer", () => {
      handleRemember({ content: "first" }, "c", CONFIG);
      handleRemember({ content: "second" }, "c", CONFIG);

      const buffer = readFileSync(
        join(tmpWorkspace, "memory", "buffer.md"),
        "utf-8",
      );
      expect(buffer).toContain("first");
      expect(buffer).toContain("second");
    });

    test("rejects empty content without writing", () => {
      const result = handleRemember({ content: "   " }, "conv-test-4", CONFIG);

      expect(result.success).toBe(false);
      expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
      expect(
        queuedJobs().filter((job) => job.type === "embed_pkb_file"),
      ).toEqual([]);
    });
  });

  describe("handleRemember — memory.v2.enabled off", () => {
    test("still writes to memory/, never the PKB tree", () => {
      const result = handleRemember(
        { content: "buffered regardless of the v2 flag" },
        "conv-v1-1",
        CONFIG_V2_OFF,
      );

      expect(result.success).toBe(true);

      const memoryDir = join(tmpWorkspace, "memory");
      const buffer = readFileSync(join(memoryDir, "buffer.md"), "utf-8");
      expect(buffer).toContain("buffered regardless of the v2 flag");
      const archive = readFileSync(
        join(memoryDir, "archive", todaysArchiveBasename()),
        "utf-8",
      );
      expect(archive).toContain("buffered regardless of the v2 flag");

      // The PKB tree is never written and no PKB re-index jobs are enqueued.
      expect(existsSync(join(tmpWorkspace, "pkb"))).toBe(false);
      expect(
        queuedJobs().filter((job) => job.type === "embed_pkb_file"),
      ).toEqual([]);
    });
  });

  describe("handleRemember — batch (array) content", () => {
    test("v2: writes every fact from an array in a single call", () => {
      const result = handleRemember(
        { content: ["fact one", "fact two", "fact three"] },
        "conv-batch-1",
        CONFIG,
      );

      expect(result).toEqual({
        success: true,
        message: "Saved 3 facts to knowledge base.",
        facts: ["fact one", "fact two", "fact three"],
      });

      const memoryDir = join(tmpWorkspace, "memory");
      const buffer = readFileSync(join(memoryDir, "buffer.md"), "utf-8");
      expect(buffer).toContain("fact one");
      expect(buffer).toContain("fact two");
      expect(buffer).toContain("fact three");
      // Three independent timestamped bullets from the one call.
      expect(buffer.match(/^- /gm)?.length).toBe(3);

      const archive = readFileSync(
        join(memoryDir, "archive", todaysArchiveBasename()),
        "utf-8",
      );
      expect(archive).toContain("fact one");
      expect(archive).toContain("fact three");
    });

    test("batched call with the v2 flag off still writes memory/ and enqueues nothing", () => {
      const result = handleRemember(
        { content: ["alpha", "beta", "gamma"] },
        "conv-batch-2",
        CONFIG_V2_OFF,
      );

      expect(result.success).toBe(true);

      const buffer = readFileSync(
        join(tmpWorkspace, "memory", "buffer.md"),
        "utf-8",
      );
      expect(buffer).toContain("alpha");
      expect(buffer).toContain("beta");
      expect(buffer).toContain("gamma");
      expect(buffer.match(/^- /gm)?.length).toBe(3);

      expect(
        queuedJobs().filter((job) => job.type === "embed_pkb_file"),
      ).toEqual([]);
    });

    test("drops blank entries and rejects an all-empty array", () => {
      const ok = handleRemember(
        { content: ["   ", " kept fact ", ""] },
        "conv-batch-3",
        CONFIG,
      );
      expect(ok).toEqual({
        success: true,
        message: "Saved to knowledge base.",
        facts: ["kept fact"],
      });
      const buffer = readFileSync(
        join(tmpWorkspace, "memory", "buffer.md"),
        "utf-8",
      );
      expect(buffer).toContain("kept fact");
      expect(buffer.match(/^- /gm)?.length).toBe(1);

      const empty = handleRemember(
        { content: ["   ", ""] },
        "conv-batch-4",
        CONFIG,
      );
      expect(empty.success).toBe(false);
      expect(empty.message).toContain("content is required");
    });

    test("single-string content still records exactly one fact", () => {
      const result = handleRemember(
        { content: "lone fact" },
        "conv-batch-5",
        CONFIG,
      );
      expect(result.success).toBe(true);
      expect(result.message).toBe("Saved to knowledge base.");
      const buffer = readFileSync(
        join(tmpWorkspace, "memory", "buffer.md"),
        "utf-8",
      );
      expect(buffer).toContain("lone fact");
      expect(buffer.match(/^- /gm)?.length).toBe(1);
    });
  });
});
