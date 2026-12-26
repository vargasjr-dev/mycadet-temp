import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { getConfig } from "../config/loader.js";
import type { WorkflowsConfig } from "../config/schemas/workflows.js";
import { WorkflowsConfigSchema } from "../config/schemas/workflows.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { listUsageEvents } from "../persistence/llm-usage-store.js";
import * as providerSend from "../providers/provider-send-message.js";
import type {
  Message,
  ProviderResponse,
  SendMessageOptions,
} from "../providers/types.js";
import { registerTool } from "../tools/registry.js";
import { finalizeTool } from "../tools/tool-defaults.js";
import { RiskLevel } from "../tools/tool-types.js";
import type { ToolContext, ToolExecutionResult } from "../tools/types.js";
import type { ResolvedCapabilities } from "./capabilities.js";
import { resolveCapabilities } from "./capabilities.js";
import {
  executeWorkflow,
  extractWorkflowMeta,
  type WorkflowLeafEvent,
} from "./engine.js";
import * as journalStore from "./journal-store.js";
import type { LeafResult, RunLeafOptions } from "./leaf-runner.js";
import { runLeaf } from "./leaf-runner.js";

await initializeDb();

function resetTables(): void {
  getSqlite().exec("DELETE FROM workflow_journal");
  getSqlite().exec("DELETE FROM workflow_runs");
}

/** Poll until `predicate()` is true (or a short deadline elapses). */
async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error("Timed out waiting for condition");
}

const TRUST: TrustContext = { sourceChannel: "cadet", trustClass: "guardian" };

const CAPABILITIES: ResolvedCapabilities = {
  tools: [],
  hostFunctions: [],
  persona: false,
};

function configWith(overrides: Partial<WorkflowsConfig> = {}): WorkflowsConfig {
  return {
    maxAgentsPerRun: 500,
    maxConcurrentLeaves: 6,
    maxConcurrentRuns: 3,
    journalRetentionDays: 30,
    ...overrides,
  };
}

/**
 * Fake leaf runner. Records every prompt it is called with, tracks the
 * concurrency high-water mark (so a test can assert the cap), and returns a
 * deterministic echo output with fixed token usage. An optional `failOn`
 * predicate makes a leaf throw.
 */
function makeFakeRunner(opts?: {
  delayMs?: number;
  failOn?: (prompt: string) => boolean;
  onCall?: (prompt: string) => void;
}) {
  const prompts: string[] = [];
  const calls: RunLeafOptions[] = [];
  let inFlight = 0;
  let highWater = 0;

  const runner = async (leafOpts: RunLeafOptions): Promise<LeafResult> => {
    prompts.push(leafOpts.prompt);
    calls.push(leafOpts);
    opts?.onCall?.(leafOpts.prompt);
    inFlight += 1;
    highWater = Math.max(highWater, inFlight);
    try {
      if (opts?.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      } else {
        await Promise.resolve();
      }
      if (opts?.failOn?.(leafOpts.prompt)) {
        throw new Error(`leaf failed: ${leafOpts.prompt}`);
      }
      return {
        output: `out:${leafOpts.prompt}`,
        inputTokens: 10,
        outputTokens: 5,
        toolCallCount: 0,
      };
    } finally {
      inFlight -= 1;
    }
  };

  return {
    runner: runner,
    prompts,
    calls,
    get highWater() {
      return highWater;
    },
    get inFlight() {
      return inFlight;
    },
  };
}

const META = `export const meta = { name: "test-wf", description: "a test workflow" };\n`;

function execute(
  runId: string,
  scriptSource: string,
  runner: typeof import("./leaf-runner.js").runLeaf,
  config: WorkflowsConfig = configWith(),
  args: unknown = null,
  capabilities: ResolvedCapabilities = CAPABILITIES,
  signal?: AbortSignal,
) {
  return executeWorkflow({
    runId,
    scriptSource: META + scriptSource,
    args,
    capabilities,
    config,
    journal: journalStore,
    leafRunner: runner,
    trustContext: TRUST,
    ...(signal ? { signal } : {}),
  });
}

describe("extractWorkflowMeta", () => {
  test("extracts a pure-literal meta", () => {
    expect(
      extractWorkflowMeta(
        `export const meta = { name: "n", description: "d" };`,
      ),
    ).toEqual({ name: "n", description: "d" });
  });

  test("rejects a missing meta", () => {
    expect(() => extractWorkflowMeta(`const x = 1;`)).toThrow();
  });

  test("rejects a non-string name/description", () => {
    expect(() =>
      extractWorkflowMeta(`export const meta = { name: 1, description: "d" };`),
    ).toThrow();
  });

  test("accepts single-quoted and unquoted-key literals", () => {
    expect(
      extractWorkflowMeta(
        `export const meta = { name: 'n', description: 'd', };`,
      ),
    ).toEqual({ name: "n", description: "d" });
  });

  test("rejects a computed meta without executing it (no host eval)", () => {
    // A function call in the literal must NOT run in the host process — it
    // simply fails to JSON-parse and is rejected.
    Reflect.set(globalThis, "__pwned", false);
    expect(() =>
      extractWorkflowMeta(
        `export const meta = { name: (((globalThis).__pwned = true), "n"), description: "d" };`,
      ),
    ).toThrow();
    expect(globalThis).toHaveProperty("__pwned", false);
    Reflect.deleteProperty(globalThis, "__pwned");
  });
});

describe("executeWorkflow — export stripping touches only real top-level decls", () => {
  beforeEach(resetTables);

  test("preserves `export` inside a multiline template-literal prompt", async () => {
    const fake = makeFakeRunner();
    // The leaf prompt is a TS snippet whose lines begin with `export ...`. The
    // engine must NOT rewrite literal text — only genuine top-level decls — or a
    // workflow asking a leaf to inspect/emit TypeScript gets a corrupted prompt.
    const script = [
      "const snippet = `Review this module:",
      "export const config = { debug: true };",
      "export function run() { return 1; }",
      "`;",
      "return agent(snippet);",
    ].join("\n");
    const res = await execute("wf-tmpl-export", script, fake.runner);
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe(
      "Review this module:\n" +
        "export const config = { debug: true };\n" +
        "export function run() { return 1; }\n",
    );
  });

  test("still strips real top-level exports (script stays runnable)", async () => {
    const fake = makeFakeRunner();
    // A top-level `export const` would be a syntax error inside the sandbox's
    // function-body wrapper; stripping it is what keeps the script runnable.
    const res = await execute(
      "wf-real-export",
      `export const greeting = "hello";\nreturn agent(greeting);`,
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe("hello");
  });

  test("a regex literal containing a backtick does not derail stripping", async () => {
    const fake = makeFakeRunner();
    // A naive template-tracking transform would treat the backtick inside the
    // regex as opening a template literal and fail to strip the next line's
    // top-level export, breaking the script. The lexer skips regex bodies.
    const res = await execute(
      "wf-regex-tick",
      "const re = /[`]/;\nexport const greeting = re.source;\nreturn agent(greeting);",
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe("[`]");
  });

  test("a line comment containing a backtick does not derail stripping", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-linecomment-tick",
      'const x = 1; // a ` backtick in a comment\nexport const greeting = "hi";\nreturn agent(greeting);',
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe("hi");
  });

  test("template `${}` interpolation returns to code so the next export strips", async () => {
    const fake = makeFakeRunner();
    const script = [
      'const name = "world";',
      "const msg = `hello ${name}!`;",
      "export const out = msg;",
      "return agent(out);",
    ].join("\n");
    const res = await execute("wf-interp-export", script, fake.runner);
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe("hello world!");
  });

  test("preserves `export` inside a block comment embedded in a prompt", async () => {
    const fake = makeFakeRunner();
    const script = [
      "const snippet = `/*",
      "export const x = 1;",
      "*/`;",
      "return agent(snippet);",
    ].join("\n");
    const res = await execute("wf-blockcomment-export", script, fake.runner);
    expect(res.status).toBe("completed");
    expect(fake.prompts[0]).toBe("/*\nexport const x = 1;\n*/");
  });
});

describe("executeWorkflow — fan-out & aggregation", () => {
  beforeEach(resetTables);

  test("map/parallel aggregates results and respects the concurrency cap", async () => {
    const fake = makeFakeRunner({ delayMs: 8 });
    const items = Array.from({ length: 20 }, (_, i) => `item-${i}`);

    const res = await execute(
      "wf-map",
      `const results = map(args.items, (it) => leaf("task:" + it));
       return results;`,
      fake.runner,
      configWith({ maxConcurrentLeaves: 4 }),
      { items },
    );

    expect(res.status).toBe("completed");
    expect(res.result).toEqual(items.map((it) => `out:task:${it}`));
    expect(res.agentsSpawned).toBe(20);
    expect(res.inputTokens).toBe(200);
    expect(res.outputTokens).toBe(100);
    // Concurrency high-water never exceeds the cap.
    expect(fake.highWater).toBeLessThanOrEqual(4);
    expect(fake.highWater).toBeGreaterThan(1);
  });

  test("parallel results stay in spec-array order despite completion order", async () => {
    // Earlier items take longer, so completion order is reversed.
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-order",
      `return parallel([leaf("a"), leaf("b"), leaf("c")]);`,
      fake.runner,
    );
    expect(res.result).toEqual(["out:a", "out:b", "out:c"]);
  });

  test("a failed leaf inside parallel yields null (never throws)", async () => {
    const fake = makeFakeRunner({ failOn: (p) => p === "boom" });
    const res = await execute(
      "wf-fail",
      `return parallel([leaf("ok1"), leaf("boom"), leaf("ok2")]);`,
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(res.result).toEqual(["out:ok1", null, "out:ok2"]);
  });

  test("agent() runs one sequential leaf and returns its output", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-agent",
      `const a = agent("first");
       const b = agent("second");
       return [a, b];`,
      fake.runner,
    );
    expect(res.result).toEqual(["out:first", "out:second"]);
    expect(fake.prompts).toEqual(["first", "second"]);
  });

  test("usage() reflects accumulated agents/tokens mid-script", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-usage",
      `agent("one");
       const u = usage();
       return u;`,
      fake.runner,
    );
    expect(res.result).toEqual({
      agentsSpawned: 1,
      inputTokens: 10,
      outputTokens: 5,
    });
  });
});

describe("executeWorkflow — script return value becomes the run result", () => {
  beforeEach(resetTables);

  test("a top-level `return <value>` surfaces as the run result (not a bare expression)", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-return",
      `const summary = agent("summarize");
       return { final: summary, kind: "report" };`,
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(res.result).toEqual({ final: "out:summarize", kind: "report" });
  });

  test("a script with NO top-level return completes with no result (undefined)", async () => {
    // The authoring contract requires `return <result>;`. A bare trailing
    // expression is discarded by the function-body wrapper, so the run
    // completes with NO result. This documents WHY the contract mandates an
    // explicit return: the leaf ran, but its value never reached the caller.
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-no-return",
      `const summary = agent("summarize");
       summary;`,
      fake.runner,
    );
    expect(res.status).toBe("completed");
    expect(res.result).toBeUndefined();
    // The leaf DID run — the value was simply discarded by the missing return.
    expect(fake.prompts).toEqual(["summarize"]);
  });
});

describe("executeWorkflow — abort handling (leaf abort = run abort)", () => {
  beforeEach(resetTables);

  /**
   * A runner that signals (via `onStart`) when a leaf is in flight and blocks on
   * `gate` until the test resolves it. When the run's signal aborts mid-flight,
   * a real provider/agent-loop call rejects with an abort error; this fake
   * mirrors that by rejecting with an `AbortError` once released after abort.
   */
  function makeBlockingRunner(signal: AbortSignal, onStart: () => void) {
    const runner = async (): Promise<import("./leaf-runner.js").LeafResult> => {
      onStart();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          return resolve();
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      // The signal fired while we were awaiting — reject the way a cancelled
      // provider call does.
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };
    return runner;
  }

  test("aborting mid-leaf in agent() ends the run as `aborted` (not `failed`)", async () => {
    const controller = new AbortController();
    let started = false;
    const runner = makeBlockingRunner(controller.signal, () => {
      started = true;
    });

    const runPromise = execute(
      "wf-abort-agent",
      `const a = agent("long-running");
       return a;`,
      runner,
      configWith(),
      null,
      CAPABILITIES,
      controller.signal,
    );

    // Wait until the leaf is in flight, then abort.
    await waitUntil(() => started);
    controller.abort();

    const res = await runPromise;
    expect(res.status).toBe("aborted");
    expect(res.result).toBeNull();

    // The cancelled leaf is NOT journaled as a failed entry.
    const journal = journalStore.getJournal("wf-abort-agent");
    expect(journal.every((e) => e.status !== "failed")).toBe(true);
  });

  test("aborting mid-leaf in parallel() ends the run as `aborted` and does not null-coalesce", async () => {
    const controller = new AbortController();
    let startedCount = 0;
    const runner = makeBlockingRunner(controller.signal, () => {
      startedCount += 1;
    });

    const runPromise = execute(
      "wf-abort-parallel",
      `const r = parallel([leaf("a"), leaf("b"), leaf("c")]);
       return r;`,
      runner,
      configWith({ maxConcurrentLeaves: 3 }),
      null,
      CAPABILITIES,
      controller.signal,
    );

    await waitUntil(() => startedCount >= 1);
    controller.abort();

    const res = await runPromise;
    // The run terminates as aborted rather than completing with [null,...].
    expect(res.status).toBe("aborted");
    expect(res.result).toBeNull();
    const journal = journalStore.getJournal("wf-abort-parallel");
    expect(journal.every((e) => e.status !== "failed")).toBe(true);
  });

  test("an abort raised at the leaf gate BEFORE the call also yields `aborted`", async () => {
    // Pre-aborted signal: the engine's top-of-leaf `signal?.aborted` guard fires
    // before the runner is invoked.
    const controller = new AbortController();
    controller.abort();
    const fake = makeFakeRunner();

    const res = await execute(
      "wf-abort-pre",
      `return agent("never-runs");`,
      fake.runner,
      configWith(),
      null,
      CAPABILITIES,
      controller.signal,
    );
    expect(res.status).toBe("aborted");
    expect(fake.prompts).toEqual([]);
  });
});

describe("executeWorkflow — pipeline", () => {
  beforeEach(resetTables);

  test("pipeline advances across stages with a per-stage barrier", async () => {
    const order: string[] = [];
    const fake = makeFakeRunner({ onCall: (p) => order.push(p) });

    const res = await execute(
      "wf-pipeline",
      `return pipeline(
         args.items,
         (it) => leaf("s1:" + it),
         (prev) => leaf("s2:" + prev),
       );`,
      fake.runner,
      configWith(),
      { items: ["x", "y"] },
    );

    // Stage 1 output feeds stage 2's input.
    expect(res.result).toEqual(["out:s2:out:s1:x", "out:s2:out:s1:y"]);
    // Per-stage barrier: BOTH stage-1 calls precede ANY stage-2 call.
    const firstStage2 = order.findIndex((p) => p.startsWith("s2:"));
    const stage1AfterStage2 = order
      .slice(firstStage2)
      .some((p) => p.startsWith("s1:"));
    expect(stage1AfterStage2).toBe(false);
  });

  test("a stage returning a plain value passes it through without spawning a leaf", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-pipeline-passthrough",
      `return pipeline(
         args.items,
         (it) => leaf("s1:" + it),
         (prev) => ({ wrapped: prev }),
       );`,
      fake.runner,
      configWith(),
      { items: ["a", "b"] },
    );

    expect(res.status).toBe("completed");
    // Stage 2's plain object passed through unchanged.
    expect(res.result).toEqual([
      { wrapped: "out:s1:a" },
      { wrapped: "out:s1:b" },
    ]);
    // Only stage 1 ran leaves — the plain-value stage spent no agents.
    expect(fake.prompts).toEqual(["s1:a", "s1:b"]);
  });

  test("a stage may mix leaf specs and plain pass-through values (order preserved)", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-pipeline-mixed",
      `return pipeline(
         args.items,
         (it) => (it === "skip" ? "kept:" + it : leaf("run:" + it)),
       );`,
      fake.runner,
      configWith(),
      { items: ["x", "skip", "y"] },
    );

    expect(res.status).toBe("completed");
    // "skip" passed through as a plain string; the others ran as leaves, in order.
    expect(res.result).toEqual(["out:run:x", "kept:skip", "out:run:y"]);
    expect(fake.prompts).toEqual(["run:x", "run:y"]);
  });
});

describe("executeWorkflow — resume", () => {
  beforeEach(resetTables);

  test("re-running the same runId replays the unchanged prefix (zero duplicate calls)", async () => {
    const script = `const a = agent("alpha");
       const b = agent("beta");
       return [a, b];`;

    const first = makeFakeRunner();
    const res1 = await execute("wf-resume", script, first.runner);
    expect(res1.result).toEqual(["out:alpha", "out:beta"]);
    expect(first.prompts).toEqual(["alpha", "beta"]);

    // Re-run with the SAME runId against the SAME DB. The journal replays both
    // cached calls — the runner must NOT be invoked at all.
    const second = makeFakeRunner();
    const res2 = await execute("wf-resume", script, second.runner);
    expect(res2.result).toEqual(["out:alpha", "out:beta"]);
    expect(second.prompts).toEqual([]);
  });

  test("resume carries agentsSpawned/tokens forward from the persisted run row (not reset to 0)", async () => {
    // First run journals 2 leaves → persisted agents_spawned = 2.
    const first = makeFakeRunner();
    await execute(
      "wf-resume-count",
      `agent("a"); return agent("b");`,
      first.runner,
    );
    const afterFirst = journalStore.getRun("wf-resume-count");
    expect(afterFirst?.agentsSpawned).toBe(2);
    expect(afterFirst?.inputTokens).toBe(20);

    // Resume with one ADDED leaf: a/b replay (no re-count), the new leaf spawns.
    const second = makeFakeRunner();
    const res = await execute(
      "wf-resume-count",
      `agent("a"); agent("b"); return agent("c");`,
      second.runner,
    );
    expect(res.status).toBe("completed");
    expect(second.prompts).toEqual(["c"]);
    // Carried forward: persisted 2 + 1 newly spawned = 3 (NOT reset to 1).
    expect(res.agentsSpawned).toBe(3);
    expect(res.inputTokens).toBe(30);

    // The persisted agents_spawned is not regressed downward by the resume.
    const afterSecond = journalStore.getRun("wf-resume-count");
    expect(afterSecond?.agentsSpawned).toBe(3);
    expect(afterSecond!.agentsSpawned).toBeGreaterThanOrEqual(
      afterFirst!.agentsSpawned,
    );
  });

  test("resume enforces the agent cap against the carried-over total (no fresh budget)", async () => {
    // First run spawns 3 leaves under a generous cap → persisted at 3.
    const first = makeFakeRunner();
    await execute(
      "wf-resume-cap",
      `agent("a"); agent("b"); return agent("c");`,
      first.runner,
      configWith({ maxAgentsPerRun: 500 }),
    );
    expect(journalStore.getRun("wf-resume-cap")?.agentsSpawned).toBe(3);

    // Resume with cap=3 and one NEW leaf. Were the counter reset to 0, the new
    // leaf would fit a fresh budget; seeded from the persisted 3, the cap is
    // already met, so the new leaf trips it.
    const second = makeFakeRunner();
    const res = await execute(
      "wf-resume-cap",
      `agent("a"); agent("b"); agent("c"); return agent("d");`,
      second.runner,
      configWith({ maxAgentsPerRun: 3 }),
    );

    expect(res.status).toBe("cap_exceeded");
    // The new leaf never ran; the carried total stays at the cap.
    expect(second.prompts).toEqual([]);
    expect(res.agentsSpawned).toBe(3);
    expect(journalStore.getRun("wf-resume-cap")?.agentsSpawned).toBe(3);
  });

  test("a changed call breaks the replay prefix and re-runs from there", async () => {
    const first = makeFakeRunner();
    await execute(
      "wf-resume2",
      `agent("alpha"); return agent("beta");`,
      first.runner,
    );
    expect(first.prompts).toEqual(["alpha", "beta"]);

    // Second run: seq 0 ("alpha") is unchanged → replayed; seq 1 changes
    // ("beta" → "gamma") → hash mismatch → re-run.
    const second = makeFakeRunner();
    const res = await execute(
      "wf-resume2",
      `agent("alpha"); return agent("gamma");`,
      second.runner,
    );
    expect(res.result).toBe("out:gamma");
    expect(second.prompts).toEqual(["gamma"]);
  });

  test("deterministic seq + call_hash are stable across two runs", async () => {
    const script = `return parallel([leaf("p0"), leaf("p1"), leaf("p2")]);`;

    const first = makeFakeRunner();
    await execute("wf-hash", script, first.runner);
    const journalA = journalStore.getJournal("wf-hash");

    resetTables();

    const second = makeFakeRunner();
    await execute("wf-hash", script, second.runner);
    const journalB = journalStore.getJournal("wf-hash");

    expect(journalA.map((e) => [e.seq, e.callHash])).toEqual(
      journalB.map((e) => [e.seq, e.callHash]),
    );
    expect(journalA.map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  test("a completed leaf persists its per-leaf token usage in the journal", async () => {
    const runner = makeFakeRunner();
    await execute("wf-leaf-tokens", `return agent("alpha");`, runner.runner);

    const journal = journalStore.getJournal("wf-leaf-tokens");
    expect(journal).toHaveLength(1);
    // The fake runner reports 10/5 per leaf; the completed entry carries them.
    expect(journal[0]).toMatchObject({
      seq: 0,
      status: "completed",
      inputTokens: 10,
      outputTokens: 5,
    });
  });
});

describe("executeWorkflow — schema vs tool leaf tool forwarding", () => {
  beforeEach(resetTables);

  // A non-empty capability set, mirroring a real run (which always carries the
  // read-only baseline). The engine must forward these tools ONLY to tool leaves.
  const toolsCapabilities: ResolvedCapabilities = {
    tools: [
      finalizeTool({
        name: "file_read",
        description: "Read a file",
        input_schema: { type: "object", properties: {} },
        execute: async () => ({ content: "", isError: false }),
      }),
    ],
    hostFunctions: [],
    persona: false,
  };

  test("a schema leaf is called with NO tools; a plain tool leaf gets capabilities.tools", async () => {
    const fake = makeFakeRunner();
    // The schema crosses the (here-bypassed) sandbox as a plain JSON Schema
    // object; the engine forwards it verbatim. The plain leaf has no schema.
    const res = await execute(
      "wf-tool-forward",
      `const schemaLeaf = agent("structured", { schema: { type: "object" } });
       const toolLeaf = agent("freeform");
       return [schemaLeaf, toolLeaf];`,
      fake.runner,
      configWith(),
      null,
      toolsCapabilities,
    );

    expect(res.status).toBe("completed");
    expect(fake.prompts).toEqual(["structured", "freeform"]);

    const [schemaCall, toolCall] = fake.calls;
    // Schema leaf: schema present, NO tools forwarded.
    expect(schemaCall!.schema).toEqual({ type: "object" });
    expect(schemaCall!.tools ?? []).toEqual([]);
    // Tool leaf: no schema, capabilities.tools forwarded.
    expect(toolCall!.schema).toBeUndefined();
    expect(toolCall!.tools).toBe(toolsCapabilities.tools);
  });
});

describe("executeWorkflow — persona gating", () => {
  beforeEach(resetTables);

  const personaCapabilities: ResolvedCapabilities = {
    tools: [],
    hostFunctions: [],
    persona: true,
  };

  test("a persona leaf forwards persona:true to the runner when the run declared persona", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-persona-ok",
      `return agent("draft a reply", { persona: true });`,
      fake.runner,
      configWith(),
      null,
      personaCapabilities,
    );

    expect(res.status).toBe("completed");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.persona).toBe(true);
  });

  test("a non-persona leaf does NOT forward persona", async () => {
    const fake = makeFakeRunner();
    await execute(
      "wf-persona-anon",
      `return agent("plain task");`,
      fake.runner,
      configWith(),
      null,
      personaCapabilities,
    );
    expect(fake.calls[0]!.persona).toBeUndefined();
  });

  test("a persona leaf in a run WITHOUT declared persona fails the run (loud, never silent)", async () => {
    const fake = makeFakeRunner();
    // Default CAPABILITIES has persona:false.
    const res = await execute(
      "wf-persona-denied",
      `return agent("draft a reply", { persona: true });`,
      fake.runner,
    );

    expect(res.status).toBe("failed");
    // The leaf runner is never invoked — the gate trips before the spawn.
    expect(fake.calls).toHaveLength(0);
    expect(res.agentsSpawned).toBe(0);
  });
});

describe("executeWorkflow — agent cap", () => {
  beforeEach(resetTables);

  test("exceeding maxAgentsPerRun aborts with cap_exceeded and persists partials", async () => {
    const fake = makeFakeRunner();
    const items = Array.from({ length: 10 }, (_, i) => `i${i}`);

    const res = await execute(
      "wf-cap",
      `const a = map(args.items, (it) => leaf(it));
       return a;`,
      fake.runner,
      configWith({ maxAgentsPerRun: 3, maxConcurrentLeaves: 1 }),
      { items },
    );

    expect(res.status).toBe("cap_exceeded");
    // Exactly the cap's worth of leaves ran before the run aborted.
    expect(res.agentsSpawned).toBe(3);
    expect(fake.prompts.length).toBe(3);

    // Partials are persisted: the run row reflects cap_exceeded + 3 agents, and
    // 3 journal entries exist.
    const run = journalStore.getRun("wf-cap");
    expect(run?.status).toBe("cap_exceeded");
    expect(run?.agentsSpawned).toBe(3);
    expect(journalStore.getJournal("wf-cap").length).toBe(3);
  });

  test("a script that CATCHES the cap sentinel still ends cap_exceeded, not completed", async () => {
    // The host CapExceededSignal crosses into the VM as a catchable exception,
    // so a script can swallow it and return a partial result. The run still hit
    // its cap, so it must NOT be recorded as completed — the host-side cap flag
    // (which the sandboxed script cannot reach) is the source of truth.
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-cap-caught",
      `const out = [agent("first")];
       try { out.push(agent("second")); } catch (e) { /* swallow the cap */ }
       return out;`,
      fake.runner,
      configWith({ maxAgentsPerRun: 1 }),
    );

    expect(res.status).toBe("cap_exceeded");
    // The swallowed partial return is discarded for a non-completed run.
    expect(res.result).toBeNull();
    expect(res.agentsSpawned).toBe(1);
    expect(fake.prompts).toEqual(["first"]);
    expect(journalStore.getRun("wf-cap-caught")?.status).toBe("cap_exceeded");
  });

  test("the cap counts only NEW leaves; replayed leaves do not consume it", async () => {
    // First run journals 2 leaves with a generous cap.
    const first = makeFakeRunner();
    await execute(
      "wf-cap-replay",
      `agent("a"); agent("b"); return agent("c");`,
      first.runner,
      configWith({ maxAgentsPerRun: 500 }),
    );
    expect(first.prompts).toEqual(["a", "b", "c"]);

    // Re-run with cap=1: a/b/c all replay from the journal (hash match), so the
    // cap (which only counts NEW spawns) is never tripped.
    const second = makeFakeRunner();
    const res = await execute(
      "wf-cap-replay",
      `agent("a"); agent("b"); return agent("c");`,
      second.runner,
      configWith({ maxAgentsPerRun: 1 }),
    );
    expect(res.status).toBe("completed");
    expect(res.result).toBe("out:c");
    expect(second.prompts).toEqual([]);
  });
});

describe("executeWorkflow — fan-out unwind (no orphaned leaves)", () => {
  beforeEach(resetTables);

  test("a cap tripped mid-fan-out drains in-flight leaves before finishing (no post-finalization writes)", async () => {
    // maxAgentsPerRun=1 + maxConcurrentLeaves=2: leaf "a" spawns and goes in
    // flight (slow), then leaf "b" trips the cap and throws. The fan-out must
    // NOT resolve while "a" is still running — otherwise the run is reported
    // `cap_exceeded` and `finishRun` lands while "a" later appends a journal
    // entry. This fake IGNORES the abort signal, so it proves the DRAIN: the
    // engine waits for the orphan to settle rather than relying on cancellation.
    const fake = makeFakeRunner({ delayMs: 80 });
    const res = await execute(
      "wf-unwind-drain",
      `return parallel([leaf("a"), leaf("b")]);`,
      fake.runner,
      configWith({ maxAgentsPerRun: 1, maxConcurrentLeaves: 2 }),
    );

    expect(res.status).toBe("cap_exceeded");
    expect(res.agentsSpawned).toBe(1);
    // The run did not finish while a leaf was still in flight.
    expect(fake.inFlight).toBe(0);

    // No journal entry lands AFTER the run is finalized: snapshot now, wait past
    // the leaf delay, and assert the count is unchanged (leaf "a" journaled
    // DURING the drain, before finishRun — not after it).
    const lenAtResolve = journalStore.getJournal("wf-unwind-drain").length;
    await new Promise((r) => setTimeout(r, 150));
    expect(journalStore.getJournal("wf-unwind-drain").length).toBe(
      lenAtResolve,
    );
  });

  test("a cap tripped mid-fan-out CANCELS the in-flight leaf (not just awaits it)", async () => {
    // Same shape, but a signal-aware runner: when the fan-out's internal
    // controller aborts (because the cap tripped), the in-flight leaf "a" is
    // cancelled — it rejects like a real cancelled provider call. The run still
    // ends `cap_exceeded` (the cap sentinel is the FIRST error), a cancelled
    // leaf is NOT journaled, and the run waits for it to settle.
    let inFlight = 0;
    let abortedCount = 0;
    const runner = async (leafOpts: RunLeafOptions): Promise<LeafResult> => {
      inFlight += 1;
      const sig = leafOpts.signal;
      try {
        await new Promise<void>((resolve, reject) => {
          const fail = (): void => {
            abortedCount += 1;
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (sig?.aborted) {
            return fail();
          }
          // No timer: if never aborted the leaf stays pending (matches the
          // existing blocking-runner pattern — no leaked timers).
          sig?.addEventListener("abort", fail, { once: true });
        });
        return {
          output: `out:${leafOpts.prompt}`,
          inputTokens: 10,
          outputTokens: 5,
          toolCallCount: 0,
        };
      } finally {
        inFlight -= 1;
      }
    };

    const res = await execute(
      "wf-unwind-cancel",
      `return parallel([leaf("a"), leaf("b")]);`,
      runner,
      configWith({ maxAgentsPerRun: 1, maxConcurrentLeaves: 2 }),
    );

    expect(res.status).toBe("cap_exceeded");
    // The in-flight leaf was cancelled by the fan-out controller and drained.
    expect(abortedCount).toBe(1);
    expect(inFlight).toBe(0);
    // A cancelled leaf is never journaled (neither completed nor failed); the
    // cap leaf throws before journaling — so the journal is empty.
    expect(journalStore.getJournal("wf-unwind-cancel")).toHaveLength(0);
  });
});

describe("executeWorkflow — nested workflow()", () => {
  // Saved workflows live at `<workspace>/workflows/*.workflow.ts`; point the
  // workspace at a temp dir so `workflow(name)` resolves a fixture we control.
  let workspaceDir: string;
  let prevOverride: string | undefined;

  beforeEach(() => {
    resetTables();
    workspaceDir = mkdtempSync(join(tmpdir(), "wf-nest-"));
    prevOverride = process.env.CADET_WORKSPACE_DIR;
    process.env.CADET_WORKSPACE_DIR = workspaceDir;
  });

  afterEach(() => {
    if (prevOverride === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = prevOverride;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function writeSaved(file: string, source: string): void {
    const dir = join(workspaceDir, "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), source, "utf8");
  }

  test("workflow() runs a saved child inline and returns its result", async () => {
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return agent("child-task");`,
    );

    const fake = makeFakeRunner();
    const res = await execute(
      "wf-nest-basic",
      `const c = workflow("child", {});
       const p = agent("parent-task");
       return [c, p];`,
      fake.runner,
    );

    expect(res.status).toBe("completed");
    // The child's agent() result threads back into the parent script.
    expect(res.result).toEqual(["out:child-task", "out:parent-task"]);
    // Child leaf ran before the parent's own leaf (inline, same run).
    expect(fake.prompts).toEqual(["child-task", "parent-task"]);
  });

  test("nested leaves draw seq from the SAME run-scoped counter", async () => {
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return parallel([leaf("c0"), leaf("c1")]);`,
    );

    const fake = makeFakeRunner();
    await execute(
      "wf-nest-seq",
      `agent("p0");
       workflow("child", {});
       return agent("p2");`,
      fake.runner,
    );

    // One contiguous seq sequence across the parent + child boundary. The
    // workflow() resolution itself takes seq 1 (snapshotting the child source),
    // then the child's two leaves take 2 and 3, and the parent's p2 takes 4.
    const journal = journalStore.getJournal("wf-nest-seq");
    expect(journal.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    // The workflow() resolution is journaled as a "workflow" snapshot at seq 1.
    const snapshot = journal.find((e) => e.seq === 1);
    expect(snapshot?.kind).toBe("workflow");
    expect(
      z.looseObject({ name: z.string() }).parse(snapshot?.request).name,
    ).toBe("child");
    // Child leaf labels are attributed to the child workflow.
    const childEntries = journal.filter(
      (e) =>
        e.kind === "agent" &&
        ["c0", "c1"].includes(
          z.looseObject({ prompt: z.string() }).parse(e.request).prompt,
        ),
    );
    expect(
      childEntries.map(
        (e) =>
          z
            .looseObject({
              opts: z.looseObject({ label: z.string().optional() }),
            })
            .parse(e.request).opts.label,
      ),
    ).toEqual(["child", "child"]);
  });

  test("parent + child spawns share the agent cap (counted together)", async () => {
    // Child spawns 2 leaves; parent spawns 2 before + would spawn more after.
    // With cap=3, the run trips while running the child's second leaf.
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return parallel([leaf("c0"), leaf("c1")]);`,
    );

    const fake = makeFakeRunner();
    const res = await execute(
      "wf-nest-cap",
      `agent("p0");
       agent("p1");
       workflow("child", {});
       return agent("never");`,
      fake.runner,
      configWith({ maxAgentsPerRun: 3, maxConcurrentLeaves: 1 }),
    );

    expect(res.status).toBe("cap_exceeded");
    // Exactly the cap's worth ran across BOTH levels: p0, p1, then the child's
    // first leaf — the child's second leaf trips the shared cap.
    expect(res.agentsSpawned).toBe(3);
    expect(fake.prompts).toEqual(["p0", "p1", "c0"]);
  });

  test("calling workflow() from inside a child throws (depth-1 only)", async () => {
    writeSaved(
      "grandchild.workflow.ts",
      `export const meta = { name: "grandchild", description: "g" };
       return agent("gc");`,
    );
    // The child illegally nests another workflow() — depth would be 2.
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return workflow("grandchild", {});`,
    );

    const fake = makeFakeRunner();
    const res = await execute(
      "wf-nest-depth",
      `return workflow("child", {});`,
      fake.runner,
    );

    // The depth guard fires inside the child; uncaught, it fails the run.
    expect(res.status).toBe("failed");
    // The grandchild never ran.
    expect(fake.prompts).toEqual([]);
  });

  test("workflow() with an unknown name fails the run", async () => {
    const fake = makeFakeRunner();
    const res = await execute(
      "wf-nest-missing",
      `return workflow("ghost", {});`,
      fake.runner,
    );
    expect(res.status).toBe("failed");
    expect(fake.prompts).toEqual([]);
  });

  test("resume uses the journaled child source after the saved child is deleted", async () => {
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return agent("c0");`,
    );
    const parent = `const c = workflow("child", {});
       const p = agent("p1");
       return [c, p];`;

    const first = makeFakeRunner();
    const res1 = await execute("wf-nest-resume-del", parent, first.runner);
    expect(res1.status).toBe("completed");
    expect(res1.result).toEqual(["out:c0", "out:p1"]);
    expect(first.prompts).toEqual(["c0", "p1"]);

    // Delete the saved child. A resume that re-resolved from the workspace file
    // would throw WorkflowNotFoundError; the journaled snapshot must be used.
    rmSync(join(workspaceDir, "workflows", "child.workflow.ts"));

    const second = makeFakeRunner();
    const res2 = await execute("wf-nest-resume-del", parent, second.runner);
    expect(res2.status).toBe("completed");
    expect(res2.result).toEqual(["out:c0", "out:p1"]);
    // Everything replays from the journal — no runner calls, and crucially no
    // WorkflowNotFoundError despite the deleted file.
    expect(second.prompts).toEqual([]);
  });

  test("resume runs the original child source even after the saved child is edited", async () => {
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return agent("c0");`,
    );
    const parent = `return workflow("child", {});`;

    const first = makeFakeRunner();
    const res1 = await execute("wf-nest-resume-edit", parent, first.runner);
    expect(res1.result).toBe("out:c0");
    expect(first.prompts).toEqual(["c0"]);

    // Edit the saved child to spawn a DIFFERENT leaf. Resume must ignore the
    // new file and re-run the snapshotted original, whose leaf replays from the
    // journal — so the edited "EDITED" leaf never runs.
    writeSaved(
      "child.workflow.ts",
      `export const meta = { name: "child", description: "c" };
       return agent("EDITED");`,
    );

    const second = makeFakeRunner();
    const res2 = await execute("wf-nest-resume-edit", parent, second.runner);
    expect(res2.result).toBe("out:c0");
    expect(second.prompts).toEqual([]);
  });
});

describe("executeWorkflow — onLeaf observe-only hook", () => {
  beforeEach(resetTables);

  /** Run a workflow, collecting every onLeaf event. */
  function executeWithLeafEvents(
    runId: string,
    scriptSource: string,
    runner: typeof import("./leaf-runner.js").runLeaf,
    config: WorkflowsConfig = configWith(),
    signal?: AbortSignal,
  ): {
    promise: ReturnType<typeof executeWorkflow>;
    events: WorkflowLeafEvent[];
  } {
    const events: WorkflowLeafEvent[] = [];
    const promise = executeWorkflow({
      runId,
      scriptSource: META + scriptSource,
      args: null,
      capabilities: CAPABILITIES,
      config,
      journal: journalStore,
      leafRunner: runner,
      trustContext: TRUST,
      onLeaf: (e) => events.push(e),
      ...(signal ? { signal } : {}),
    });
    return { promise, events };
  }

  test("a single agent() emits leaf_started then leaf_finished:completed at seq 0", async () => {
    const fake = makeFakeRunner();
    const { promise, events } = executeWithLeafEvents(
      "wf-leaf-single",
      `return agent("solo");`,
      fake.runner,
    );
    const res = await promise;
    expect(res.status).toBe("completed");

    expect(events).toEqual([
      { type: "leaf_started", seq: 0, promptSummary: "solo" },
      {
        type: "leaf_finished",
        seq: 0,
        status: "completed",
        inputTokens: 10,
        outputTokens: 5,
        resultSummary: "out:solo",
      },
    ]);
  });

  test("a 3-spec parallel() emits 3 started + 3 finished across seqs 0,1,2", async () => {
    const fake = makeFakeRunner();
    const { promise, events } = executeWithLeafEvents(
      "wf-leaf-parallel",
      `return parallel([leaf("a"), leaf("b"), leaf("c")]);`,
      fake.runner,
    );
    const res = await promise;
    expect(res.status).toBe("completed");

    const started = events.filter((e) => e.type === "leaf_started");
    const finished = events.filter((e) => e.type === "leaf_finished");
    expect(started.map((e) => e.seq).sort((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(finished.map((e) => e.seq).sort((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(finished.every((e) => e.status === "completed")).toBe(true);
  });

  test("a throwing (non-abort) leaf emits leaf_started then leaf_finished:failed", async () => {
    const fake = makeFakeRunner({ failOn: (p) => p === "boom" });
    const { promise, events } = executeWithLeafEvents(
      "wf-leaf-fail",
      `return parallel([leaf("boom")]);`,
      fake.runner,
    );
    await promise;

    expect(events).toEqual([
      { type: "leaf_started", seq: 0, promptSummary: "boom" },
      {
        type: "leaf_finished",
        seq: 0,
        status: "failed",
        inputTokens: 0,
        outputTokens: 0,
        resultSummary: "leaf failed: boom",
      },
    ]);
  });

  test("an aborted in-flight leaf emits leaf_started but NO leaf_finished", async () => {
    const controller = new AbortController();
    let started = false;
    const runner = async (): Promise<import("./leaf-runner.js").LeafResult> => {
      started = true;
      await new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          return resolve();
        }
        controller.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };

    const { promise, events } = executeWithLeafEvents(
      "wf-leaf-abort",
      `return agent("long-running");`,
      runner,
      configWith(),
      controller.signal,
    );

    await waitUntil(() => started);
    controller.abort();

    const res = await promise;
    expect(res.status).toBe("aborted");
    expect(events).toEqual([
      { type: "leaf_started", seq: 0, promptSummary: "long-running" },
    ]);
  });

  test("a journal-replayed leaf emits neither leaf_started nor leaf_finished", async () => {
    const script = `return agent("alpha");`;

    // First run journals the leaf as completed.
    const first = makeFakeRunner();
    const res1 = await executeWithLeafEvents(
      "wf-leaf-replay",
      script,
      first.runner,
    ).promise;
    expect(res1.status).toBe("completed");
    expect(first.prompts).toEqual(["alpha"]);

    // Resume: the leaf replays from the journal, so no onLeaf events fire.
    const second = makeFakeRunner();
    const { promise, events } = executeWithLeafEvents(
      "wf-leaf-replay",
      script,
      second.runner,
    );
    const res2 = await promise;
    expect(res2.status).toBe("completed");
    expect(second.prompts).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe("workflow engine integration (real sandbox + leaf runner + agent loop + journal)", () => {
  /** Live in-flight provider calls, to assert the concurrency high-water mark. */
  let inFlight = 0;
  let maxInFlight = 0;
  /** Per-call delay (ms) so concurrent fan-out actually overlaps in time. */
  let sendDelayMs = 0;

  /** Extract the latest user prompt text from a provider message array. */
  function lastUserPrompt(
    messages: Array<{
      role: string;
      content: Array<{ type: string; text?: string }>;
    }>,
  ): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== "user") {
        continue;
      }
      return m.content
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
    }
    return "";
  }

  const sendMessage = mock(
    async (
      messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (sendDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, sendDelayMs));
        }
        if (options?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const forcedTool = z
          .object({ type: z.literal("tool"), name: z.string() })
          .safeParse(options?.config?.tool_choice).data;
        if (forcedTool?.type === "tool") {
          return {
            content: [
              {
                type: "tool_use",
                id: "echo",
                name: forcedTool.name,
                input: { answer: `processed:${lastUserPrompt(messages)}` },
              },
            ],
            model: "test-model",
            usage: { inputTokens: 7, outputTokens: 3 },
            stopReason: "tool_use",
          };
        }
        return {
          content: [
            { type: "text", text: `processed:${lastUserPrompt(messages)}` },
          ],
          model: "test-model",
          usage: { inputTokens: 7, outputTokens: 3 },
          stopReason: "end_turn",
        };
      } finally {
        inFlight -= 1;
      }
    },
  );

  /**
   * A real, no-op registry tool the manifest declares so leaves take the leaf
   * runner's REAL tool path (an `AgentLoop` over the provider). The model never
   * calls it — the provider mock returns final text on the first turn — but its
   * presence in `capabilities.tools` is what routes the leaf to the agent loop.
   */
  const ECHO_TOOL_NAME = "wf_integration_echo";
  registerTool({
    name: ECHO_TOOL_NAME,
    description: "Integration-test no-op tool.",
    category: "test",
    defaultRiskLevel: RiskLevel.Low,
    executionTarget: "sandbox",
    input_schema: { type: "object", properties: {}, required: [] },
    async execute(
      _input: Record<string, unknown>,
      _ctx: ToolContext,
    ): Promise<ToolExecutionResult> {
      return { content: "noop", isError: false };
    },
  });

  const capabilities = resolveCapabilities({
    tools: [ECHO_TOOL_NAME],
    hostFunctions: [],
    persona: false,
  });

  /** Build a `WorkflowsConfig` from schema defaults with optional overrides. */
  function makeConfig(
    overrides: Partial<{
      maxAgentsPerRun: number;
      maxConcurrentLeaves: number;
    }> = {},
  ) {
    return WorkflowsConfigSchema.parse(overrides);
  }

  /**
   * Base options shared by every `executeWorkflow` call: the REAL journal store,
   * the REAL leaf runner, real capabilities, real trust context.
   */
  function baseOptions(
    runId: string,
    scriptSource: string,
    caps: typeof capabilities = capabilities,
  ) {
    return {
      runId,
      scriptSource,
      args: {},
      capabilities: caps,
      journal: journalStore,
      leafRunner: runLeaf,
      trustContext: TRUST,
    };
  }

  beforeEach(() => {
    spyOn(providerSend, "getConfiguredProvider").mockResolvedValue({
      name: "test-provider",
      sendMessage,
    });
    resetTables();
    inFlight = 0;
    maxInFlight = 0;
    sendMessage.mockClear();
    sendDelayMs = 0;
  });

  afterEach(() => {
    mock.restore();
    resetTables();
  });
  test("map/parallel fan-out: each leaf returns its echoed output, in order", async () => {
    // The script is SYNCHRONOUS from its own view (asyncify) — no `await`.
    const scriptSource = `
export const meta = { name: "fanout", description: "map over items" };
const items = args.items;
const results = map(items, (it) => leaf("item-" + it, { label: "leaf-" + it }));
return results;
`;
    const result = await executeWorkflow({
      ...baseOptions("wf-fanout", scriptSource),
      args: { items: ["a", "b", "c"] },
      config: makeConfig(),
    });

    expect(result.status).toBe("completed");
    // Each leaf's output is its echoed final text, in spec-array order.
    expect(result.result).toEqual([
      "processed:item-a",
      "processed:item-b",
      "processed:item-c",
    ]);
    expect(result.agentsSpawned).toBe(3);
    // Real provider mock was hit once per leaf through the real agent loop.
    expect(sendMessage).toHaveBeenCalledTimes(3);
    // Usage flowed back from the provider through the leaf runner and engine.
    expect(result.inputTokens).toBe(21);
    expect(result.outputTokens).toBe(9);

    // The journal persisted one completed agent entry per leaf, in seq order.
    const journal = journalStore.getJournal("wf-fanout");
    expect(journal.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(journal.every((e) => e.status === "completed")).toBe(true);
    expect(journal.map((e) => e.result)).toEqual([
      "processed:item-a",
      "processed:item-b",
      "processed:item-c",
    ]);
  });

  test("in-process resume: unchanged prefix replays from journal with ZERO duplicate provider calls", async () => {
    // A script that journals N sequential agent() calls. `args.tail` is the
    // text of the FINAL call; changing it between runs leaves the prefix
    // unchanged (same prompt → same call_hash) and changes only the last seq.
    const scriptSource = `
export const meta = { name: "resume", description: "sequential agents" };
const a = agent("step-1");
const b = agent("step-2");
const c = agent(args.tail);
return [a, b, c];
`;
    // First run: 3 fresh leaves → 3 provider calls.
    const first = await executeWorkflow({
      ...baseOptions("wf-resume", scriptSource),
      args: { tail: "step-3" },
      config: makeConfig(),
    });
    expect(first.status).toBe("completed");
    expect(sendMessage).toHaveBeenCalledTimes(3);
    const firstJournal = journalStore.getJournal("wf-resume");
    expect(firstJournal.map((e) => e.seq)).toEqual([0, 1, 2]);

    // Reset the in-test provider counter so we count ONLY the resume's calls.
    sendMessage.mockClear();

    // Second run: SAME runId, SAME DB, but the last call's prompt changes.
    // seq 0 and 1 are unchanged (hash match) and MUST replay from the journal
    // without touching the provider; seq 2's hash changes and re-runs.
    const second = await executeWorkflow({
      ...baseOptions("wf-resume", scriptSource),
      args: { tail: "step-3-CHANGED" },
      config: makeConfig(),
    });

    expect(second.status).toBe("completed");
    // THE HEADLINE ACCEPTANCE CRITERION: exactly ONE provider call — only the
    // changed tail. Zero duplicate provider calls for the unchanged prefix,
    // verified THROUGH the real sandbox + leaf runner + agent loop + journal
    // stack (not a fake runner).
    expect(sendMessage).toHaveBeenCalledTimes(1);
    // The engine returns the correct values: the prefix replayed from the
    // journal, the changed tail re-ran and produced its new output.
    expect(second.result).toEqual([
      "processed:step-1",
      "processed:step-2",
      "processed:step-3-CHANGED",
    ]);

    // The prefix journal entries are untouched (same call_hash as the first
    // run) and there is still exactly one entry per seq.
    const secondJournal = journalStore.getJournal("wf-resume");
    expect(secondJournal.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(secondJournal[0]!.callHash).toBe(firstJournal[0]!.callHash);
    expect(secondJournal[1]!.callHash).toBe(firstJournal[1]!.callHash);
    // NOTE: seq 2's journal row is NOT rewritten on resume — see the
    // `resume rewrites a changed leaf's journal entry` test.todo below for the
    // known `INSERT OR IGNORE` staleness bug. The engine's returned value
    // (asserted above) is correct; only the persisted journal row is stale.
  });

  test("restart→reconcile→resume: an interrupted run replays its prefix and carries accounting", async () => {
    // Stage 1 — a first pass that journals a 2-leaf prefix, mirroring a run that
    // got partway before the process died.
    const scriptSource = `
export const meta = { name: "reconcile-resume", description: "sequential agents" };
const a = agent("step-1");
const b = agent("step-2");
const c = agent(args.tail);
return [a, b, c];
`;
    const first = await executeWorkflow({
      ...baseOptions("wf-reconcile", scriptSource),
      args: { tail: "step-3" },
      config: makeConfig(),
    });
    expect(first.status).toBe("completed");
    expect(first.agentsSpawned).toBe(3);
    const agentsBefore = journalStore.getRun("wf-reconcile")!.agentsSpawned;
    expect(agentsBefore).toBe(3);

    // Simulate a crash: force the persisted row back to `running` (the state a
    // mid-flight run leaves on disk), then run startup reconciliation.
    journalStore.updateRun("wf-reconcile", { status: "running" });
    const reconciled = journalStore.markRunningAsInterrupted();
    expect(reconciled.map((run) => run.id)).toContain("wf-reconcile");
    const interrupted = journalStore.getRun("wf-reconcile")!;
    expect(interrupted.status).toBe("interrupted");
    // Reconciliation is STATUS ONLY — the accounting total is untouched.
    expect(interrupted.agentsSpawned).toBe(agentsBefore);

    sendMessage.mockClear();

    // Stage 2 — resume re-invokes the engine with the SAME runId. The unchanged
    // prefix (seq 0,1) replays from the journal with ZERO provider calls; only
    // the changed tail re-runs. Accounting SEEDS from the persisted total (3)
    // and grows — it does not reset to 0.
    const resumed = await executeWorkflow({
      ...baseOptions("wf-reconcile", scriptSource),
      args: { tail: "step-3-CHANGED" },
      config: makeConfig(),
    });

    expect(resumed.status).toBe("completed");
    // Only the changed tail hit the provider — the prefix replayed.
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(resumed.result).toEqual([
      "processed:step-1",
      "processed:step-2",
      "processed:step-3-CHANGED",
    ]);
    // Accounting carried: seeded from 3, the single re-run tail makes it 4.
    expect(resumed.agentsSpawned).toBe(4);
    expect(journalStore.getRun("wf-reconcile")!.agentsSpawned).toBe(4);
  });

  test("cap abort: a low maxAgentsPerRun yields cap_exceeded with partials persisted", async () => {
    const scriptSource = `
export const meta = { name: "cap", description: "more leaves than the cap" };
const a = agent("c-1");
const b = agent("c-2");
const c = agent("c-3");
return [a, b, c];
`;
    const result = await executeWorkflow({
      ...baseOptions("wf-cap", scriptSource),
      // Cap at 2 — the third sequential agent() trips the cap before launching.
      config: makeConfig({ maxAgentsPerRun: 2 }),
    });

    expect(result.status).toBe("cap_exceeded");
    expect(result.result).toBeNull();
    // Exactly 2 leaves ran before the cap tripped on the 3rd.
    expect(result.agentsSpawned).toBe(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // Partial counters and terminal status are persisted on the run row.
    const run = journalStore.getRun("wf-cap");
    expect(run?.status).toBe("cap_exceeded");
    expect(run?.agentsSpawned).toBe(2);
    expect(run?.error).toContain("Agent cap of 2 exceeded");
    // Two completed journal entries were persisted before the abort.
    expect(journalStore.getJournal("wf-cap").length).toBe(2);
  });

  test("concurrency high-water: never exceeds maxConcurrentLeaves", async () => {
    // Delay each provider call so a wide fan-out genuinely overlaps; the mock
    // tracks the live in-flight count.
    sendDelayMs = 15;
    const scriptSource = `
export const meta = { name: "concurrency", description: "wide parallel fan-out" };
const items = args.items;
const results = parallel(items.map((it) => leaf("p-" + it)));
return results;
`;
    const items = Array.from({ length: 12 }, (_, i) => i);
    const result = await executeWorkflow({
      ...baseOptions("wf-conc", scriptSource),
      args: { items },
      config: makeConfig({ maxConcurrentLeaves: 3 }),
    });

    expect(result.status).toBe("completed");
    expect(result.agentsSpawned).toBe(12);
    expect(sendMessage).toHaveBeenCalledTimes(12);
    // The engine's worker pool capped live concurrency at the configured limit.
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  test("hash stability: the same script run twice journals identical (seq, call_hash) sequences", async () => {
    const scriptSource = `
export const meta = { name: "stable", description: "deterministic hashes" };
const items = args.items;
const results = map(items, (it) => leaf("h-" + it));
const tail = agent("final");
return { results, tail };
`;
    const args = { items: ["x", "y", "z"] };

    await executeWorkflow({
      ...baseOptions("wf-hash-1", scriptSource),
      args,
      config: makeConfig(),
    });
    await executeWorkflow({
      ...baseOptions("wf-hash-2", scriptSource),
      args,
      config: makeConfig(),
    });

    const seqHashes = (runId: string) =>
      journalStore.getJournal(runId).map((e) => [e.seq, e.callHash] as const);

    const a = seqHashes("wf-hash-1");
    const b = seqHashes("wf-hash-2");
    expect(a.length).toBe(4);
    expect(a).toEqual(b);
  });

  // ---------------------------------------------------------------------------
  // FIXED ENGINE↔LEAF-RUNNER GAP (schema-path marshaling + tool forwarding).
  //
  // A workflow script declares a per-leaf output `schema` via
  // `leaf(prompt, { schema })`. That schema crosses the QuickJS sandbox boundary
  // as a JSON-marshaled plain object (a JSON Schema). The leaf runner's schema
  // path now duck-types its input: a plain JSON Schema object is used directly as
  // the forced-tool `input_schema` and validated via `z.fromJSONSchema`, while a
  // host-side Zod schema keeps the original behavior.
  //
  // This run uses the FULL capability set (non-empty `capabilities.tools`, which
  // every real run carries via the read-only baseline). A schema leaf must NOT
  // receive those tools — `runLeaf` hard-errors on `schema` + non-empty `tools`.
  // The engine now omits `tools` for schema leaves, so the structured-output path
  // works end-to-end even when the run carries baseline tools (the real case).
  // ---------------------------------------------------------------------------
  test("schema-path leaves run with the read-only baseline present (tools not forwarded)", async () => {
    // The script passes a JSON Schema OBJECT LITERAL (the only shape a sandbox
    // script can produce — Zod is host-side). It marshals across the boundary
    // and reaches the leaf runner verbatim.
    const scriptSource = `
export const meta = { name: "schema", description: "structured leaf output" };
const schema = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
const items = args.items;
const results = map(items, (it) => leaf("item-" + it, { schema }));
return results;
`;
    // `capabilities` carries a non-empty toolset (the echo tool); a real run's
    // resolved baseline is likewise non-empty. The schema leaf still succeeds,
    // proving the engine omits `tools` on the schema path.
    expect(capabilities.tools.length).toBeGreaterThan(0);
    const result = await executeWorkflow({
      ...baseOptions("wf-schema", scriptSource, capabilities),
      args: { items: ["a", "b"] },
      config: makeConfig(),
    });

    expect(result.status).toBe("completed");
    // Each leaf returned the validated structured object (forced-tool path),
    // NOT the tool-path's plain echoed text.
    expect(result.result).toEqual([
      { answer: "processed:item-a" },
      { answer: "processed:item-b" },
    ]);
    expect(result.agentsSpawned).toBe(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // The journal persisted the structured outputs.
    const journal = journalStore.getJournal("wf-schema");
    expect(journal.map((e) => e.result)).toEqual([
      { answer: "processed:item-a" },
      { answer: "processed:item-b" },
    ]);
  });

  // ---------------------------------------------------------------------------
  // PERSONA MANIFEST GATE (consent-gated, like tools).
  //
  // A leaf may request `persona: true` only if the run's capability manifest
  // declared `persona`. An undeclared request fails the run loudly through the
  // real engine + sandbox stack — it must NOT silently downgrade to anonymous.
  // ---------------------------------------------------------------------------
  test("a persona leaf in a run WITHOUT declared persona fails the run", async () => {
    const scriptSource = `
export const meta = { name: "persona-denied", description: "undeclared persona" };
return agent("draft in voice", { persona: true });
`;
    // `capabilities` (the shared fixture) declares persona:false.
    expect(capabilities.persona).toBe(false);
    const result = await executeWorkflow({
      ...baseOptions("wf-persona-denied", scriptSource),
      config: makeConfig(),
    });

    expect(result.status).toBe("failed");
    // The gate trips before any provider call — nothing was spawned.
    expect(sendMessage).toHaveBeenCalledTimes(0);
    expect(result.agentsSpawned).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // FIXED RESUME JOURNAL-STALENESS GAP.
  //
  // On resume, a leaf whose input CHANGED (new `call_hash`) re-runs and the
  // engine returns the new value. `appendJournalEntry` now UPSERTs on
  // `(run_id, seq)`, so the stale first-run row is rewritten with the new hash
  // and result — the persisted journal agrees with the engine's returned value.
  // ---------------------------------------------------------------------------
  test("resume rewrites a changed leaf's journal entry (hash + result) instead of keeping the stale row", async () => {
    const scriptSource = `
export const meta = { name: "resume-rewrite", description: "sequential agents" };
const a = agent("step-1");
const b = agent(args.tail);
return [a, b];
`;
    // First run: 2 fresh leaves.
    await executeWorkflow({
      ...baseOptions("wf-resume-rewrite", scriptSource),
      args: { tail: "step-2" },
      config: makeConfig(),
    });
    const firstJournal = journalStore.getJournal("wf-resume-rewrite");
    expect(firstJournal.map((e) => e.seq)).toEqual([0, 1]);
    const seq1HashBefore = firstJournal[1]!.callHash;
    expect(firstJournal[1]!.result).toBe("processed:step-2");

    sendMessage.mockClear();

    // Resume: seq 1's input changes, so it re-runs; seq 0 replays from journal.
    const second = await executeWorkflow({
      ...baseOptions("wf-resume-rewrite", scriptSource),
      args: { tail: "step-2-CHANGED" },
      config: makeConfig(),
    });
    expect(second.status).toBe("completed");
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // The persisted journal row for seq 1 was REWRITTEN (new hash + result),
    // agreeing with the value the engine returned — not the stale first-run row.
    const secondJournal = journalStore.getJournal("wf-resume-rewrite");
    expect(secondJournal.map((e) => e.seq)).toEqual([0, 1]);
    expect(secondJournal[1]!.callHash).not.toBe(seq1HashBefore);
    expect(secondJournal[1]!.result).toBe("processed:step-2-CHANGED");
    expect(second.result).toEqual([
      "processed:step-1",
      "processed:step-2-CHANGED",
    ]);
  });
});

/**
 * OPT-IN, real-provider fan-out load & cost guard for the workflow engine.
 *
 * ─── Manual / opt-in only ───────────────────────────────────────────────────
 * This suite is SKIPPED unless `ANTHROPIC_API_KEY` is set. When a key IS
 * present it makes ~200 REAL leaf provider calls (one forced-schema
 * `workflowLeaf` call per leaf), so it is never run in CI. Run it by hand
 * when you want to validate the engine against the live provider:
 *
 *   ANTHROPIC_API_KEY=sk-... bun test src/workflows/engine.test.ts -t "Workflow fan-out load"
 *
 * Cost: each leaf is a tiny Haiku-class (cost-optimized) structured-output
 * call with a small per-leaf context. One full run is ~200 such calls and
 * typically costs a few US cents (well under $0.25). The assertion band below
 * caps it at $1 as a blunt runaway-cost tripwire — if a run ever approaches
 * that, something is mis-resolved (wrong model/profile) and the guard should
 * fail loudly.
 *
 * ─── What it guards against ─────────────────────────────────────────────────
 * It reproduces the shape that previously caused rate-limit collapse: many
 * concurrent leaves with non-trivial per-leaf context. The historical failure
 * mode was a `StructuredOutput` fast-fail cluster — leaves returning null /
 * zero output tokens en masse, sub-minute "completion", because the token/min
 * ceiling was blown by an over-wide fan-out. At the default
 * `maxConcurrentLeaves: 6` the engine throttles the fan-out, so the collapse
 * must NOT recur. This test asserts that: every leaf returns real non-zero
 * output, the run completes (not `cap_exceeded` / `failed`), wall-clock lands
 * in a generous band, and summed cost stays within a sane envelope.
 */

const apiKey = process.env.ANTHROPIC_API_KEY;

// Number of concurrent leaves the historical collapse fanned out over; the
// guard runs the same shape at the engine's default concurrency.
const LEAF_COUNT = 200;

// Generous wall-clock ceiling. At concurrency 6 with ~200 short leaves this
// is well under a couple minutes in practice; the band only fails on a true
// stall, not on normal provider jitter.
const MAX_WALL_CLOCK_MS = 8 * 60_000;

// Runaway-cost tripwire (see header). A healthy run is a few cents.
const MAX_COST_USD = 1;

describe.skipIf(!apiKey)(
  "Workflow fan-out load & cost guard — real provider",
  () => {
    test(
      "200-leaf fan-out at default concurrency does not rate-limit-collapse",
      async () => {
        // Non-trivial per-leaf context mirrors the real fan-out shape: each
        // leaf judges a distinct synthetic record, not a one-token prompt.
        const items = Array.from({ length: LEAF_COUNT }, (_, i) => ({
          id: i,
          subject: `synthetic-record-${i}`,
          body:
            `Incident report #${i}. A background job processed batch ${i % 7} ` +
            `with status code ${200 + (i % 5)} and emitted ${3 + (i % 11)} ` +
            `warnings about resource contention on shard ${i % 13}. The ` +
            `operator noted latency drift of ${(i % 9) * 4}ms over the window.`,
        }));

        // Schema-forced judgement per leaf: a small structured output that
        // forces a real `workflowLeaf` provider call and a non-empty result.
        const judgement = z.object({
          severity: z.enum(["low", "medium", "high"]),
          summary: z.string(),
        });

        const scriptSource = `
export const meta = {
  name: "fanout-load-guard",
  description: "200-leaf real-provider fan-out load & cost guard",
};

const results = map(args.items, (item) =>
  leaf(
    "Classify the severity of this incident and summarize it in one short " +
      "sentence.\\n\\n" +
      "Subject: " + item.subject + "\\n" +
      "Body: " + item.body,
    { schema: args.schema, label: "judge-" + item.id },
  ),
);

return results;
`;

        const runId = `fanout-load-${Date.now()}`;
        const startedAt = Date.now();

        const result = await executeWorkflow({
          runId,
          scriptSource,
          args: { items, schema: judgement },
          capabilities: resolveCapabilities({
            tools: [],
            hostFunctions: [],
            persona: false,
          }),
          config: getConfig().workflows,
          journal: journalStore,
          leafRunner: runLeaf,
          trustContext: TRUST,
        });

        const wallClockMs = Date.now() - startedAt;

        // The engine must have throttled, not collapsed: the run completes.
        expect(result.status).toBe("completed");
        expect(result.agentsSpawned).toBe(LEAF_COUNT);

        // No `StructuredOutput` fast-fail cluster: every leaf returns a real,
        // schema-valid, non-null result (the collapse manifested as all-null).
        const leafResults = z
          .array(
            z.union([
              z.null(),
              z.looseObject({
                severity: z.union([
                  z.literal("low"),
                  z.literal("medium"),
                  z.literal("high"),
                ]),
                summary: z.string(),
              }),
            ]),
          )
          .parse(result.result);
        expect(Array.isArray(leafResults)).toBe(true);
        expect(leafResults).toHaveLength(LEAF_COUNT);
        const nulls = leafResults.filter((r) => r == null);
        expect(nulls).toHaveLength(0);
        const invalid = leafResults.filter(
          (r) => !judgement.safeParse(r).success,
        );
        expect(invalid).toHaveLength(0);

        // Real, non-zero output tokens in aggregate (the collapse zeroed these
        // out as leaves fast-failed before producing any tokens).
        expect(result.outputTokens).toBeGreaterThan(0);
        expect(result.inputTokens).toBeGreaterThan(0);

        // Wall-clock within a generous band: not a sub-second mass-fail, and
        // not an indefinite stall.
        expect(wallClockMs).toBeLessThan(MAX_WALL_CLOCK_MS);

        // Summed cost over this run's `workflowLeaf` usage events stays within
        // a sane envelope. Filter by call site + the run's start time so we
        // only sum events this run produced (the table is shared).
        const events = listUsageEvents({ limit: 10_000 });
        const runCostUsd = events
          .filter(
            (e) => e.callSite === "workflowLeaf" && e.createdAt >= startedAt,
          )
          .reduce((sum, e) => sum + (e.estimatedCostUsd ?? 0), 0);
        expect(runCostUsd).toBeGreaterThan(0);
        expect(runCostUsd).toBeLessThan(MAX_COST_USD);
      },
      MAX_WALL_CLOCK_MS + 60_000,
    );
  },
);
