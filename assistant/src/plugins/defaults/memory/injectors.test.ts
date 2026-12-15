import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { setConfig } from "../../../__tests__/helpers/set-config.js";
import type { Message } from "../../../providers/types.js";
import { getWorkspacePromptPath } from "../../../util/layout.js";
import type { Injector, TurnContext } from "../../types.js";
import { memoryInjectors } from "./injectors.js";
import { getPkbRoot } from "./v1/pkb/types.js";

/**
 * v2 read-side cutover behavior for the PKB-derived default injectors.
 *
 * When `getConfig().memory.v2.enabled` is true:
 *   - `pkb-context` silences itself (concept pages own retrieval).
 *   - `pkb-reminder` silences itself (the v2 static `<memory>` block
 *     supplants the generic recall/remember nudge).
 *   - `now-md` fires unchanged (workspace state, independent of PKB).
 *
 * Seeds `memory.v2.enabled` into the workspace config (and mirrors it in the
 * mocked plugin config accessor) so each test can flip the effective gate
 * state. Mocks the PKB hybrid search so the reminder-with-hints branch can
 * resolve deterministically when called.
 */

let memoryState: {
  enabled?: boolean;
  v2: { enabled: boolean };
  v3?: { live?: boolean };
} = { v2: { enabled: false } };

/**
 * Set the memory gate state: seeds the workspace config for real (covering
 * any loader-based readers) and drives the mocked plugin accessor below.
 */
function setMemoryState(state: typeof memoryState): void {
  memoryState = state;
  setConfig("memory", {
    ...state,
    retrieval: { scratchpadInjection: { enabled: true } },
  });
}

function setV2Active(enabled: boolean): void {
  setMemoryState({ v2: { enabled } });
}

// The PKB silencing gate reads the plugin's own config accessor.
mock.module("./config.js", () => ({
  getMemoryConfig: () => ({
    ...memoryState,
    retrieval: { scratchpadInjection: { enabled: true } },
  }),
}));

mock.module("./v1/pkb/pkb-search.js", () => ({
  searchPkbFiles: async () => [],
}));

const { applyRuntimeInjections } =
  await import("../../../daemon/conversation-runtime-assembly.js");
const { registerDefaultPluginInjectors } = await import("../index.js");

function makeTurnContext(): TurnContext {
  return {
    requestId: "req-test-1",
    conversationId: "conv-test-1",
    turnIndex: 0,
    trust: {
      sourceChannel: "cadet",
      trustClass: "guardian",
    },
  };
}

function tailTexts(messages: Message[]): string[] {
  const tail = messages[messages.length - 1];
  return tail.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text);
}

const RUN_MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "What next?" }] },
];

describe("PKB injector v2 cutover behavior", () => {
  // The pkb-reminder gate derives PKB-active state from the workspace
  // (`readPkbContext()` returning content) behind the guardian trust on
  // `makeTurnContext()`, so seed a default auto-injected PKB file rather than
  // passing a flag.
  beforeEach(() => {
    registerDefaultPluginInjectors();
    setV2Active(false);
    mkdirSync(getPkbRoot(), { recursive: true });
    writeFileSync(
      join(getPkbRoot(), "INDEX.md"),
      "workspace knowledge index",
      "utf-8",
    );
    // now-md sources NOW.md from the workspace behind the same guardian trust,
    // so seed the file rather than passing a flag.
    const nowPath = getWorkspacePromptPath("NOW.md");
    mkdirSync(dirname(nowPath), { recursive: true });
    writeFileSync(nowPath, "Current focus: shipping G2.1", "utf-8");
  });
  afterEach(() => {
    rmSync(getPkbRoot(), { recursive: true, force: true });
    rmSync(getWorkspacePromptPath("NOW.md"), { force: true });
  });

  test("v2 inactive → pkb-context, pkb-reminder, and now-md all produce blocks", async () => {
    const result = await applyRuntimeInjections(RUN_MESSAGES, {
      ...makeTurnContext(),
    });

    const texts = tailTexts(result.messages);
    expect(texts.some((t) => t.includes("<knowledge_base>"))).toBe(true);
    expect(texts.some((t) => t.includes("<system_reminder>"))).toBe(true);
    expect(texts.some((t) => t.includes("<NOW.md"))).toBe(true);
  });

  test("v2 active → pkb-context and pkb-reminder silenced; now-md still fires", async () => {
    setV2Active(true);
    const result = await applyRuntimeInjections(RUN_MESSAGES, {
      ...makeTurnContext(),
    });

    const texts = tailTexts(result.messages);
    expect(texts.some((t) => t.includes("<knowledge_base>"))).toBe(false);
    expect(texts.some((t) => t.includes("<system_reminder>"))).toBe(false);
    expect(texts.some((t) => t.includes("<NOW.md"))).toBe(true);
    expect(texts).toContain("What next?");
  });

  test("v3 live with the v2 flag off → pkb-context and pkb-reminder silenced", async () => {
    setMemoryState({ v2: { enabled: false }, v3: { live: true } });
    const result = await applyRuntimeInjections(RUN_MESSAGES, {
      ...makeTurnContext(),
    });

    const texts = tailTexts(result.messages);
    expect(texts.some((t) => t.includes("<knowledge_base>"))).toBe(false);
    expect(texts.some((t) => t.includes("<system_reminder>"))).toBe(false);
  });

  test("memory disabled → pkb-context and pkb-reminder stay silenced even with no engine active", async () => {
    setMemoryState({ enabled: false, v2: { enabled: false } });
    const result = await applyRuntimeInjections(RUN_MESSAGES, {
      ...makeTurnContext(),
    });

    const texts = tailTexts(result.messages);
    expect(texts.some((t) => t.includes("<knowledge_base>"))).toBe(false);
    expect(texts.some((t) => t.includes("<system_reminder>"))).toBe(false);
  });
});

/**
 * Tests for the `memory-v2-static` runtime injector.
 *
 * Covers:
 *   - Returns null when the v2 static memory files are absent/empty.
 *   - Returns null when `mode === "minimal"`.
 *   - Wraps content in `<info>...</info>` and uses
 *     `after-memory-prefix` placement.
 *   - Escapes any `</info>` substring inside the authored content so the
 *     wrapper cannot be broken out of.
 *   - Skips (re)injection when the `<info>` block is already present in the
 *     turn's working messages (presence detection — the block persists in
 *     history between compactions).
 *   - Still injects when only a dynamic `<memory>` activation block is present
 *     (that wrapper must not be mistaken for the static block) — both on a
 *     normal turn and after compaction strips the prior `<info>` block.
 *
 * The injector sources its content itself via `readMemoryV2StaticContent()`
 * behind the personal-memory trust gate, so each test seeds the workspace
 * memory files rather than passing the content in as an option. The v2 gates
 * (`memory.enabled`, `memory.v2.enabled`) are on by schema default, so the
 * real config loader needs no seeding.
 */

function findInjector(name: string): Injector {
  const injector = memoryInjectors.find((i) => i.name === name);
  if (!injector) {
    throw new Error(`injector '${name}' not registered`);
  }
  return injector;
}

function makeContext(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    requestId: "req-test",
    conversationId: "conv-test",
    turnIndex: 0,
    trust: { sourceChannel: "cadet", trustClass: "guardian" },
    ...overrides,
  };
}

/** Seed a single v2 static memory section under `## Essentials`. */
function seedEssentials(body: string): void {
  const path = getWorkspacePromptPath("memory/essentials.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf-8");
}

function seedThreads(body: string): void {
  const path = getWorkspacePromptPath("memory/threads.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf-8");
}

function seedBuffer(body: string): void {
  const path = getWorkspacePromptPath("memory/buffer.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf-8");
}

function clearV2StaticFiles(): void {
  for (const file of [
    "memory/essentials.md",
    "memory/threads.md",
    "memory/recent.md",
    "memory/buffer.md",
  ]) {
    rmSync(getWorkspacePromptPath(file), { force: true });
  }
}

const memoryV2StaticInjector = findInjector("memory-v2-static");

describe("memory-v2-static injector", () => {
  beforeEach(() => {
    setV2Active(true);
    clearV2StaticFiles();
  });
  afterEach(() => clearV2StaticFiles());

  test("returns null when the v2 static memory files are absent", async () => {
    const ctx = makeContext();
    expect(await memoryV2StaticInjector.produce(ctx)).toBeNull();
  });

  test("returns null in minimal mode even with content", async () => {
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext({ mode: "minimal" });
    expect(await memoryV2StaticInjector.produce(ctx)).toBeNull();
  });

  test("wraps content in <info>...</info> with after-memory-prefix placement", async () => {
    seedEssentials("Alice prefers VS Code.");
    seedThreads("Open: ship PR.");
    const ctx = makeContext();

    const block = await memoryV2StaticInjector.produce(ctx);
    expect(block).not.toBeNull();
    expect(block!.id).toBe("memory-v2-static");
    expect(block!.placement).toBe("after-memory-prefix");
    expect(block!.text).toBe(
      "<info>\n## Essentials\n\nAlice prefers VS Code.\n\n## Threads\n\nOpen: ship PR.\n</info>",
    );
  });

  test("suppresses the Buffer section on memoryV2Consolidation turns", async () => {
    seedEssentials("Alice prefers VS Code.");
    seedBuffer("- [Apr 27, 9:00 AM] backlog entry");

    const consolidationBlock = await memoryV2StaticInjector.produce(
      makeContext({ callSite: "memoryV2Consolidation" }),
    );
    expect(consolidationBlock).not.toBeNull();
    expect(consolidationBlock!.text).toContain("## Essentials");
    expect(consolidationBlock!.text).not.toContain("## Buffer");

    // Other call sites (and untagged turns) keep the buffer section.
    const mainBlock = await memoryV2StaticInjector.produce(makeContext());
    expect(mainBlock!.text).toContain("## Buffer");
  });

  test("escapes inner </info> closing tags so the wrapper cannot be broken out of", async () => {
    seedEssentials("Text with </info> embedded.");
    const ctx = makeContext();

    const block = await memoryV2StaticInjector.produce(ctx);
    expect(block).not.toBeNull();
    expect(block!.text).toBe(
      "<info>\n## Essentials\n\nText with &lt;/info&gt; embedded.\n</info>",
    );
  });

  test("skips (re)injection when the <info> block is already present", async () => {
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext();
    const runMessages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "<info>\nstale memory\n</info>" },
          { type: "text", text: "What next?" },
        ],
      },
    ];
    expect(await memoryV2StaticInjector.produce(ctx, runMessages)).toBeNull();
  });

  test("injects the <info> block even when a dynamic <memory> activation block is present", async () => {
    // Regression (#33612): the v2 *dynamic* activation block uses the
    // `<memory>…</memory>` wrapper and `prepareMemory` prepends it to the tail
    // user message every turn, before this injector runs. The static injector
    // must NOT treat that as its own `<info>` block — doing so suppressed the
    // static block on essentially every turn.
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext();
    const runMessages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<memory>\n# memory/concepts/foo.md\nactivated page summary\n</memory>",
          },
          { type: "text", text: "What next?" },
        ],
      },
    ];
    const block = await memoryV2StaticInjector.produce(ctx, runMessages);
    expect(block).not.toBeNull();
    expect(block!.id).toBe("memory-v2-static");
    expect(block!.text).toBe(
      "<info>\n## Essentials\n\nAlice prefers VS Code.\n</info>",
    );
  });

  test("reinjects the <info> block after compaction strips it, alongside a fresh <memory> block", async () => {
    // Post-compaction state: `stripInjectionsForCompaction` removed the prior
    // `<info>` block, and the next turn's `prepareMemory` re-added a fresh
    // dynamic `<memory>` block ahead of the chain. With no `<info>` present, the
    // injector must reinject it rather than skip on the `<memory>` block.
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext();
    const postCompactMessages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "<memory>\nactivated page summary\n</memory>" },
          { type: "text", text: "Continue please." },
        ],
      },
    ];
    const block = await memoryV2StaticInjector.produce(
      ctx,
      postCompactMessages,
    );
    expect(block).not.toBeNull();
    expect(block!.id).toBe("memory-v2-static");
    expect(block!.text).toContain("## Essentials");
  });

  test("skips (re)injection when the <info> block is carried in a flattened history block", async () => {
    // Regression: when a historical user message's separate injection content
    // blocks get collapsed into one text block (observed after a daemon restart
    // / plugin hot-reload rebuilt the rendered history mid-conversation — the
    // blocks are joined with "\n"), the `<info>` wrapper is no longer its own
    // block but a newline-delimited section inside a larger block. Presence
    // detection must still recognize it; otherwise the injector re-injects a
    // duplicate `<info>` onto the new tail (the double-injection bug).
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext();
    const flattenedFirstUser = [
      "<workspace>\nRoot: /ws\nFiles: a.md\n</workspace>",
      "<turn_context>\ncurrent_time: now\n</turn_context>",
      "<memory>\nactivated page summary\n</memory>",
      "<info>\n## Essentials\n\nAlice prefers VS Code.\n</info>",
      "what should we do next?",
    ].join("\n");
    const runMessages: Message[] = [
      { role: "user", content: [{ type: "text", text: flattenedFirstUser }] },
      { role: "assistant", content: [{ type: "text", text: "On it." }] },
      { role: "user", content: [{ type: "text", text: "great, continue" }] },
    ];
    expect(await memoryV2StaticInjector.produce(ctx, runMessages)).toBeNull();
  });

  test("still injects when a user message opens an <info> tag without closing it", async () => {
    // False-positive guard: the wrapper matcher requires BOTH the opening and
    // closing tags, so user prose that merely opens an injection-like tag must
    // not be mistaken for a carried block and suppress injection.
    seedEssentials("Alice prefers VS Code.");
    const ctx = makeContext();
    const runMessages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "<info>\n is this how the tag works?" },
        ],
      },
    ];
    const block = await memoryV2StaticInjector.produce(ctx, runMessages);
    expect(block).not.toBeNull();
    expect(block!.id).toBe("memory-v2-static");
  });
});
