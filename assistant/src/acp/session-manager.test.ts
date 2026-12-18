import { tmpdir } from "node:os";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import * as acp from "@agentclientprotocol/sdk";
import { count, eq } from "drizzle-orm";
import { z } from "zod";

import {
  type AcpSessionUpdateEvent,
  AcpSessionUpdateEventSchema,
} from "../api/events/acp-session-update.js";
import type { AssistantEvent } from "../api/index.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { acpSessionHistory } from "../persistence/schema/acp.js";
import { installAcpConfigStub } from "./__tests__/helpers/acp-config-stub.js";
import {
  clearHistory,
  insertHistoryRow,
  readHistoryRow,
} from "./__tests__/helpers/acp-history-db.js";
import {
  MODEL_OPTION_MODELS,
  modelOption,
  modelOptionWithoutCurrent,
  nonModelOption,
} from "./__tests__/helpers/acp-model-option.js";
import { requireSessionStatus } from "./__tests__/helpers/acp-session-status.js";
import { installExecFileStub } from "./__tests__/helpers/exec-file-stub.js";
import { installWhichStub } from "./__tests__/helpers/which-stub.js";
import { claudeCredentialRefused } from "./acp-auth-marker-store.js";
import { AcpAgentProcess } from "./agent-process.js";
import { AcpAuthRequiredError, isAcpAuthRequired } from "./auth-required.js";
import { CadetAcpClientHandler } from "./client-handler.js";
import type { AcpSessionState, AcpUsageSnapshot } from "./types.js";
import { AcpConfigOptionRefusedError } from "./types.js";

// Records every `cancel(protocolSessionId)` the manager dispatches to a fake
// process, so tests can assert which sessions were cancelled.
const cancelCalls: string[] = [];

/** Config options each `createSession` reports, one entry per call. */
let scriptedConfigOptions: SessionConfigOption[][] = [];
/**
 * When set, `createSession` stalls on this gate before it answers, so a test
 * can drive a notification into the still-open call.
 */
let createSessionGate: Promise<void> | null = null;
/** Every `setConfigOption` the manager dispatched to a fake process. */
const setConfigOptionCalls: Array<{
  sessionId: string;
  configId: string;
  value: string | boolean;
}> = [];
/** What `setConfigOption` answers with; an Error is thrown instead. */
let setConfigOptionResult: SessionConfigOption[] | Error | null = null;
/** Answers per call when set, so one round trip can be slower than the next. */
let setConfigOptionResponder:
  | ((value: string | boolean) => Promise<SessionConfigOption[]>)
  | null = null;

interface FakeClient {
  sessionUpdate(params: unknown): Promise<void>;
}

const fakeCaps = { loadSession: false, resume: false };
/** Chunks the fake replays through the client handler during loadSession. */
let replayChunks: string[] = [];
/** When set, prompt() throws synchronously (steerOrResume teardown tests). */
let promptThrowsSync = false;
/**
 * When set, resumeSession() stalls on this gate. Lets tests observe the
 * post-registration "initializing" window where the SessionEntry exists but
 * the resume has not yet settled.
 */
let resumeSessionGate: Promise<void> | null = null;
/** Config options session/resume and session/load report back. */
let resumeConfigOptions: SessionConfigOption[] = [];
/**
 * One `config_option_update` per entry, announced during session/load's
 * replay, the way an adapter reports what the reattached session moved
 * through before the load resolves.
 */
let replayConfigOptionUpdates: SessionConfigOption[][] = [];
const fakeInstances: FakeAcpAgentProcess[] = [];

class FakeAcpAgentProcess {
  killed = false;
  spawnedCwd: string | null = null;
  loadSessionCalls: Array<{ sessionId: string; cwd: string }> = [];
  resumeSessionCalls: Array<{ sessionId: string; cwd: string }> = [];
  promptCalls: Array<{ sessionId: string; text: string }> = [];
  resolvePrompt: ((v: { stopReason: string }) => void) | null = null;

  constructor(
    public readonly agentId: string,
    public readonly config: {
      command: string;
      args: string[];
      env?: Record<string, string | undefined>;
    },
    private readonly clientFactory: (agent: unknown) => FakeClient,
  ) {
    fakeInstances.push(this);
  }

  spawn(cwd: string): void {
    this.spawnedCwd = cwd;
  }

  async initialize(): Promise<void> {}

  get supportsLoadSession(): boolean {
    return fakeCaps.loadSession;
  }

  get supportsSessionResume(): boolean {
    return fakeCaps.resume;
  }

  async createSession(
    _cwd: string,
  ): Promise<{ sessionId: string; configOptions: SessionConfigOption[] }> {
    if (createSessionGate) {
      await createSessionGate;
    }
    return {
      sessionId: `proto-${this.agentId}`,
      configOptions: scriptedConfigOptions.shift() ?? [],
    };
  }
  async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<{ configOptions: SessionConfigOption[] }> {
    this.loadSessionCalls.push({ sessionId, cwd });
    // Replay history through the client handler before resolving, exactly
    // as a real agent does per the ACP spec for session/load.
    for (const text of replayChunks) {
      await this.emitChunk(text);
    }
    for (const configOptions of replayConfigOptionUpdates) {
      await this.emitConfigOptions(configOptions);
    }
    return { configOptions: resumeConfigOptions };
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
  ): Promise<{ configOptions: SessionConfigOption[] }> {
    if (resumeSessionGate) {
      await resumeSessionGate;
    }
    this.resumeSessionCalls.push({ sessionId, cwd });
    return { configOptions: resumeConfigOptions };
  }

  /** Answers the way an adapter does: the selector now sits on `value`. */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    setConfigOptionCalls.push({ sessionId, configId, value });
    if (setConfigOptionResponder) {
      return setConfigOptionResponder(value);
    }
    if (setConfigOptionResult instanceof Error) {
      throw setConfigOptionResult;
    }
    if (setConfigOptionResult) {
      return setConfigOptionResult;
    }
    return typeof value === "string"
      ? [modelOption(value)]
      : resumeConfigOptions;
  }

  /** Drives a config_option_update through the real client handler. */
  async emitConfigOptions(configOptions: SessionConfigOption[]): Promise<void> {
    await this.clientFactory(this).sessionUpdate({
      sessionId: "proto-old",
      update: { sessionUpdate: "config_option_update", configOptions },
    });
  }

  /** Drives an agent_message_chunk through the real client handler. */
  async emitChunk(text: string): Promise<void> {
    await this.clientFactory(this).sessionUpdate({
      sessionId: "proto-old",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
  }

  /** Drives a usage_update through the real client handler. */
  async emitUsage(used: number, size: number, cost?: number): Promise<void> {
    await this.clientFactory(this).sessionUpdate({
      sessionId: "proto-old",
      update: {
        sessionUpdate: "usage_update",
        used,
        size,
        cost:
          cost === undefined ? undefined : { amount: cost, currency: "USD" },
      },
    });
  }

  prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
    if (promptThrowsSync) {
      throw new Error("prompt transport dead");
    }
    this.promptCalls.push({ sessionId, text });
    return new Promise((res) => {
      this.resolvePrompt = res;
    });
  }

  async cancel(sessionId: string): Promise<void> {
    cancelCalls.push(sessionId);
  }

  markStderr(): number {
    return 0;
  }

  stderrSince(): string {
    return "";
  }

  kill(): void {
    this.killed = true;
  }
}

mock.module("./agent-process.js", () => ({
  AcpAgentProcess: FakeAcpAgentProcess,
}));

// Env-prep stub: credential-broker plumbing has its own suite. Tests that
// need to observe the manager mid-resume (dispose, pending-id visibility)
// set `prepareAgentEnvGate` to stall the resume here. Each resolved command
// it is called with is recorded so resume tests can assert it ran AFTER
// resolution (the real helper is the sole token-injection point), and it
// mirrors that contract by injecting CLAUDE_CODE_OAUTH_TOKEN into the
// returned config — at spawn time only, never during the auto-install phase.
let prepareAgentEnvGate: Promise<void> | null = null;
let prepareAgentEnvCommands: string[] = [];
mock.module("./prepare-agent-env.js", () => ({
  prepareAgentEnv: async (agentConfig: {
    command: string;
    args: string[];
    env?: Record<string, string | undefined>;
  }) => {
    if (prepareAgentEnvGate) {
      await prepareAgentEnvGate;
    }
    prepareAgentEnvCommands.push(agentConfig.command);
    return {
      ...agentConfig,
      env: {
        ...agentConfig.env,
        CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      },
    };
  },
}));

// Resolver stub: defaults to resolving every id to the claude adapter.
type ResolveResult =
  | {
      ok: true;
      agent: { command: string; args: string[]; model?: string };
    }
  | { ok: false; reason: "binary_not_found"; hint: string; command: string };
let resolveImpl: (id: string) => ResolveResult = () => ({
  ok: true,
  agent: { command: "claude-agent-acp", args: [] },
});
const realResolveModule = await import("./resolve-agent.js");
mock.module("./resolve-agent.js", () => ({
  ...realResolveModule,
  resolveAcpAgent: (id: string) => resolveImpl(id),
}));

// Auto-install stubs: resume now resolves through resolveAgentWithAutoInstall
// (the same sandboxed `bun` path as spawn), so a binary_not_found resolution
// reaches `ensureAdapterInstalled`, which probes `bun` via Bun.which and
// shells out via execFile. Stub both — process-global, installed BEFORE the
// session-manager (and thus auto-install) module is imported below — so the
// install is never a real one. Default: bun absent (no install attempted).

const {
  execScripts,
  execFileMock,
  reset: resetExecStub,
} = installExecFileStub();
const which = installWhichStub();
/** Fixed resolved `bun` path so install script keys are predictable. */
const BUN_BIN = "/usr/local/bin/bun";
/** Key the exec stub uses for the global install. */
const BUN_ADD_KEY = `${BUN_BIN} add`;

await installAcpConfigStub();
const { AcpResumeError, AcpSessionManager, AcpSessionNotFoundError } =
  await import("./session-manager.js");
// Imported dynamically (after the exec/which stubs above) so auto-install.js
// binds to the mocked node:child_process, exactly like session-manager.js.
const { _resetAdapterInstallCacheForTests } = await import("./auto-install.js");

await initializeDb();

function countHistoryRows(): number {
  return getDb().select({ total: count() }).from(acpSessionHistory).get()!
    .total;
}

afterAll(() => {
  which.restore();
});

beforeEach(() => {
  clearHistory();
  fakeInstances.length = 0;
  fakeCaps.loadSession = false;
  fakeCaps.resume = false;
  replayChunks = [];
  promptThrowsSync = false;
  prepareAgentEnvGate = null;
  prepareAgentEnvCommands = [];
  resumeSessionGate = null;
  resumeConfigOptions = [];
  replayConfigOptionUpdates = [];

  setConfigOptionResult = null;
  scriptedConfigOptions = [];
  createSessionGate = null;
  setConfigOptionResponder = null;
  cancelCalls.length = 0;
  setConfigOptionCalls.length = 0;
  resolveImpl = () => ({
    ok: true,
    agent: { command: "claude-agent-acp", args: [] },
  });
  // Default: bun absent, no install scripts, install cache cleared. Tests
  // that exercise the auto-install path opt in via which/execScripts.
  resetExecStub();
  _resetAdapterInstallCacheForTests();
  which.setWhich({});
});

type Manager = InstanceType<typeof AcpSessionManager>;
describe("AcpSessionManager — parentConversationId population", () => {
  const noopSend = () => {};

  test("getStatus(id) returns parentConversationId matching the spawn argument", async () => {
    const manager = new AcpSessionManager(5);

    const { acpSessionId } = await manager.spawn(
      "agent-1",
      { command: "echo", args: ["hi"] },
      "do something",
      "/tmp",
      "conv-parent-abc",
      noopSend,
    );

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.parentConversationId).toBe("conv-parent-abc");
  });

  test("getStatus() returns an array where every entry has parentConversationId populated", async () => {
    const manager = new AcpSessionManager(5);

    await manager.spawn(
      "agent-1",
      { command: "echo", args: ["hi"] },
      "task 1",
      "/tmp",
      "conv-parent-1",
      noopSend,
    );
    await manager.spawn(
      "agent-2",
      { command: "echo", args: ["hi"] },
      "task 2",
      "/tmp",
      "conv-parent-2",
      noopSend,
    );

    const states = manager.getStatus();
    const parents = states.map((s) => s.parentConversationId).sort();
    expect(parents).toEqual(["conv-parent-1", "conv-parent-2"]);
  });
});

describe("AcpSessionManager — cancelForParent", () => {
  const noopSend = () => {};

  test("cancels only the sessions spawned by the given parent", async () => {
    cancelCalls.length = 0;
    const manager = new AcpSessionManager(5);

    const a1 = await manager.spawn(
      "agent-a1",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "parent-A",
      noopSend,
    );
    const a2 = await manager.spawn(
      "agent-a2",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "parent-A",
      noopSend,
    );
    const b1 = await manager.spawn(
      "agent-b1",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "parent-B",
      noopSend,
    );

    // WHEN parent-A is cancelled
    const count = manager.cancelForParent("parent-A");

    // THEN it reports the two parent-A sessions and leaves parent-B alone
    expect(count).toBe(2);

    // Let the detached per-session cancels settle (each awaits a protocol
    // notification before flipping status).
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requireSessionStatus(manager, a1.acpSessionId).status).toBe(
      "cancelled",
    );
    expect(requireSessionStatus(manager, a2.acpSessionId).status).toBe(
      "cancelled",
    );
    expect(requireSessionStatus(manager, b1.acpSessionId).status).toBe(
      "running",
    );

    // AND the cancel reached each parent-A agent process exactly once.
    expect(cancelCalls.sort()).toEqual(["proto-agent-a1", "proto-agent-a2"]);
  });

  test("returns 0 and dispatches nothing when the parent has no sessions", () => {
    cancelCalls.length = 0;
    const manager = new AcpSessionManager(5);

    expect(manager.cancelForParent("parent-with-nothing")).toBe(0);
    expect(cancelCalls).toEqual([]);
  });
});

describe("AcpSessionManager: model selection at spawn", () => {
  /**
   * Spawns one session with the ladder rungs the case cares about set, and
   * returns the events it emitted alongside the resulting state.
   */
  async function spawnWithModel(opts: {
    conversationId: string;
    agentId?: string;
    agentModel?: string;
    requestedModel?: string;
  }): Promise<{
    state: AcpSessionState;
    sent: AssistantEvent[];
    requestedModel?: string;
    effectiveModel?: string;
    modelWarning?: string;
  }> {
    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const { acpSessionId, requestedModel, effectiveModel, modelWarning } =
      await manager.spawn(
        opts.agentId ?? "agent-model",
        { command: "echo", args: ["hi"], model: opts.agentModel },
        "task",
        "/tmp",
        opts.conversationId,
        (msg) => sent.push(msg),
        opts.requestedModel ? { model: opts.requestedModel } : {},
      );
    return {
      state: requireSessionStatus(manager, acpSessionId),
      sent,
      requestedModel,
      effectiveModel,
      modelWarning,
    };
  }

  /** The model value the adapter was asked to select, if it was asked. */
  function selectedValue(): string | boolean | undefined {
    return setConfigOptionCalls[0]?.value;
  }

  test("state carries the model and options the adapter reported", async () => {
    scriptedConfigOptions = [[modelOption("opus")]];

    const { effectiveModel, state } = await spawnWithModel({
      conversationId: "conv-report",
    });

    expect(state.model).toBe("opus");
    expect(effectiveModel).toBe("opus");
    expect(state.availableModels).toEqual(MODEL_OPTION_MODELS);
    // Nothing was requested and the adapter is already on a model, so it was
    // never asked to change.
    expect(setConfigOptionCalls).toEqual([]);
  });

  test("the spawn result owns requested-model normalization", async () => {
    scriptedConfigOptions = [[modelOption("default")]];

    const manager = new AcpSessionManager(5);
    const result = await manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-normalized-request",
      () => {},
      { model: "  opus  " },
    );

    expect(result.requestedModel).toBe("opus");
    expect(selectedValue()).toBe("opus");
  });

  test("the model event follows the spawned event", async () => {
    scriptedConfigOptions = [[modelOption("opus")]];

    const { sent } = await spawnWithModel({ conversationId: "conv-event" });

    expect(sent.map((e) => e.type)).toEqual([
      "acp_session_spawned",
      "acp_session_model_update",
    ]);
    expect(sent[1]).toMatchObject({
      model: "opus",
      availableModels: MODEL_OPTION_MODELS,
    });
  });

  test("an adapter with no model selector publishes nothing and stays unset", async () => {
    const { state, sent } = await spawnWithModel({
      conversationId: "conv-no-selector",
      requestedModel: "opus",
    });

    expect(state.model).toBeUndefined();
    expect(state.availableModels).toBeUndefined();
    expect(setConfigOptionCalls).toEqual([]);
    expect(sent.map((e) => e.type)).toEqual(["acp_session_spawned"]);
    // A model that cannot be applied is not a failed spawn.
    expect(state.status).toBe("running");
  });

  test("a caller who asked for a model is told the agent cannot select one", async () => {
    const { modelWarning } = await spawnWithModel({
      conversationId: "conv-no-selector-warned",
      requestedModel: "opus",
    });

    expect(modelWarning).toBe(
      'Agent "agent-model" does not support model selection, so the ' +
        "session is running on the agent's own model.",
    );
  });

  test("an inherited model on an agent with no selector warns nobody", async () => {
    const { modelWarning } = await spawnWithModel({
      conversationId: "conv-no-selector-inherited",
      agentModel: "opus",
    });

    expect(modelWarning).toBeUndefined();
  });

  test("an explicit request outranks the agent's own model", async () => {
    scriptedConfigOptions = [[modelOption("default")]];

    await spawnWithModel({
      conversationId: "conv-ladder",
      agentModel: "fable",
      requestedModel: "opus",
    });

    expect(setConfigOptionCalls).toEqual([
      { sessionId: "proto-agent-model", configId: "model", value: "opus" },
    ]);
  });

  test("the agent's own model applies when the ask names none", async () => {
    scriptedConfigOptions = [[modelOption("default")]];

    await spawnWithModel({
      conversationId: "conv-ladder",
      agentModel: "fable",
    });

    expect(selectedValue()).toBe("fable");
  });

  test("a spawn with no rung set leaves the adapter on its own model", async () => {
    scriptedConfigOptions = [[modelOption("default")]];

    const { state } = await spawnWithModel({ conversationId: "conv-ladder" });

    expect(setConfigOptionCalls).toEqual([]);
    expect(state.model).toBe("default");
  });

  test("the pin records the value the adapter confirmed", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    // The adapter resolves the alias it was handed to a full model id.
    setConfigOptionResult = [modelOption("claude-opus-4-5")];

    const { effectiveModel, state } = await spawnWithModel({
      conversationId: "conv-pin",
      requestedModel: "opus",
    });

    expect(state.model).toBe("claude-opus-4-5");
    expect(effectiveModel).toBe("claude-opus-4-5");
  });

  test("an inherited model the adapter refuses warns nobody", async () => {
    scriptedConfigOptions = [[modelOption("opus")]];
    setConfigOptionResult = new AcpConfigOptionRefusedError(
      "Invalid value for config option model: nope",
    );

    const { modelWarning, state } = await spawnWithModel({
      conversationId: "conv-refused-inherited",
      agentModel: "nope",
    });

    // Logged, not surfaced: nobody typed this model here.
    expect(modelWarning).toBeUndefined();
    expect(state.model).toBe("opus");
  });

  test("a refused model warns and runs unpinned", async () => {
    scriptedConfigOptions = [[modelOption("opus")]];
    setConfigOptionResult = new AcpConfigOptionRefusedError(
      "Invalid value for config option model: nope",
    );

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const result = await manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-refused",
      (msg) => sent.push(msg),
      { model: "nope" },
    );

    expect(result.modelWarning).toBe(
      "Invalid value for config option model: nope",
    );
    expect(result.effectiveModel).toBe("opus");
    const state = requireSessionStatus(manager, result.acpSessionId);
    // The run is live on whatever the adapter chose for itself.
    expect(state.status).toBe("running");
    expect(state.model).toBe("opus");
    expect(sent.map((e) => e.type)).toEqual([
      "acp_session_spawned",
      "acp_session_model_update",
    ]);
  });

  test("an authentication failure during the pin surfaces as auth required", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    setConfigOptionResult = new AcpAuthRequiredError(
      "agent-model",
      "Claude refused the configured credential",
    );

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const spawned = manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-pin-auth",
      (msg) => sent.push(msg),
      { model: "opus" },
    );

    const failure = await spawned.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(isAcpAuthRequired(failure)).toBe(true);
    expect(sent).toEqual([]);
    expect(manager.getStatus()).toEqual([]);
  });

  test("Claude's message-shaped 401 during the pin surfaces as auth required", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    // Not the structured auth_required answer: the CLI's own words, which the
    // adapter relays as a generic internal error carrying them in `data`, and
    // which the spawn boundary only recognises once the manager classifies.
    setConfigOptionResult = new acp.RequestError(-32603, "Internal error", {
      details: "Failed to authenticate. Please run /login",
    });

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const spawned = manager.spawn(
      "claude",
      {
        command: "claude-agent-acp",
        args: [],
        credentialDigest: "digest-pin-401",
      },
      "task",
      "/tmp",
      "conv-pin-auth-message",
      (msg) => sent.push(msg),
      { model: "opus" },
    );

    const failure = await spawned.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(AcpAuthRequiredError);
    expect(isAcpAuthRequired(failure)).toBe(true);
    expect(failure).toHaveProperty(
      "message",
      "Failed to authenticate. Please run /login",
    );
    // The refused credential is written down, so no later spawn resolves it.
    expect(claudeCredentialRefused("digest-pin-401")).toBe(true);
    expect(sent).toEqual([]);
    expect(manager.getStatus()).toEqual([]);
  });

  test("a message-shaped 401 with no payload classifies off the message", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    setConfigOptionResult = new Error(
      "Failed to authenticate. Please run /login",
    );

    const failure = await new AcpSessionManager(5)
      .spawn(
        "claude",
        { command: "claude-agent-acp", args: [] },
        "task",
        "/tmp",
        "conv-pin-auth-plain",
        () => {},
        { model: "opus" },
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );

    expect(failure).toBeInstanceOf(AcpAuthRequiredError);
    expect(failure).toHaveProperty(
      "message",
      "Failed to authenticate. Please run /login",
    );
  });

  test("the message-shaped 401 is still recognised when the adapter runs by full path", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    setConfigOptionResult = new acp.RequestError(-32603, "Internal error", {
      details: "Not logged in",
    });

    const manager = new AcpSessionManager(5);
    const failure = await manager
      .spawn(
        "claude",
        { command: "/opt/bin/claude-agent-acp", args: [] },
        "task",
        "/tmp",
        "conv-pin-auth-path",
        () => {},
        { model: "opus" },
      )
      .then(
        () => undefined,
        (err: unknown) => err,
      );

    expect(isAcpAuthRequired(failure)).toBe(true);
    expect(manager.getStatus()).toEqual([]);
  });

  test("a pin the connection cannot carry tears the spawn down", async () => {
    scriptedConfigOptions = [[modelOption("default")]];
    // A plain Error is how the SDK rejects a request when the stream closes
    // or the process exits: not the adapter's answer, so not a refusal.
    setConfigOptionResult = new Error("ACP connection closed");

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    await expect(
      manager.spawn(
        "agent-model",
        { command: "echo", args: ["hi"] },
        "task",
        "/tmp",
        "conv-pin-transport",
        (msg) => sent.push(msg),
        { model: "opus" },
      ),
    ).rejects.toThrow("ACP connection closed");

    // The pin was attempted, then nothing was announced or prompted, and
    // nothing is left registered.
    expect(setConfigOptionCalls).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(manager.getStatus()).toEqual([]);
  });

  test("a pin answered without the selector warns and leaves no model", async () => {
    scriptedConfigOptions = [[modelOption("sonnet")]];
    // The adapter takes the call, then answers with a set that advertises no
    // model selection at all.
    setConfigOptionResult = [nonModelOption()];

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const result = await manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-pin-dropped",
      (msg) => sent.push(msg),
      { model: "opus" },
    );

    expect(result.modelWarning).toBe(
      'Agent "agent-model" does not support model selection, so the ' +
        "session is running on the agent's own model.",
    );
    const state = requireSessionStatus(manager, result.acpSessionId);
    expect(state.model).toBeUndefined();
    expect(state.availableModels).toEqual([]);
    // The withdrawal goes out before the session is announced, which no
    // client holds an entry for yet, and the spawn's own model event stays
    // silent for an adapter with nothing to select.
    expect(sent.map((e) => e.type)).toEqual([
      "acp_session_model_update",
      "acp_session_spawned",
    ]);
    expect(sent[0]).toEqual({
      type: "acp_session_model_update",
      acpSessionId: result.acpSessionId,
      modelRevisionEpoch: state.modelRevisionEpoch!,
      modelRevision: 1,
      availableModels: [],
    });
  });

  test("a selector announced while the pin was open is withdrawn from clients", async () => {
    scriptedConfigOptions = [[modelOption("sonnet")]];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    setConfigOptionResponder = async () => {
      await held;
      return [nonModelOption()];
    };

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const spawned = manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-pin-announced",
      (msg) => sent.push(msg),
      { model: "opus" },
    );
    await waitForConfigOptionCalls(1);
    const acpSessionId = manager.getActiveAndPendingIds()[0]!;
    // The adapter reports a selector of its own while the pin is still open,
    // which reaches clients right away.
    await emitConfigOptions(manager, acpSessionId, [modelOption("opus")]);
    release();
    await spawned;

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.model).toBeUndefined();
    expect(state.availableModels).toEqual([]);
    expect(sent.filter((e) => e.type === "acp_session_model_update")).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId,
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 1,
        model: "opus",
        availableModels: MODEL_OPTION_MODELS,
      },
      {
        type: "acp_session_model_update",
        acpSessionId,
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 2,
        availableModels: [],
      },
    ]);
  });

  test("an inherited model whose pin loses the selector warns nobody", async () => {
    scriptedConfigOptions = [[modelOption("sonnet")]];
    setConfigOptionResult = [nonModelOption()];

    const { modelWarning, state } = await spawnWithModel({
      conversationId: "conv-pin-dropped-inherited",
      agentModel: "opus",
    });

    expect(modelWarning).toBeUndefined();
    expect(state.model).toBeUndefined();
  });
});

/** The client handler the manager wired for a session, to drive updates. */
function clientHandlerFor(
  manager: Manager,
  acpSessionId: string,
): CadetAcpClientHandler {
  const entry = manager["sessions"].get(acpSessionId);
  if (!entry) {
    throw new Error(`No ACP session registered for "${acpSessionId}"`);
  }
  return entry.clientHandler;
}

/**
 * Drives a `config_option_update` through a session's real client handler,
 * the way an adapter reports a model change it made on its own.
 */
async function emitConfigOptions(
  manager: Manager,
  acpSessionId: string,
  options: SessionConfigOption[],
  sessionId = "proto-agent-model",
): Promise<void> {
  await clientHandlerFor(manager, acpSessionId).sessionUpdate({
    sessionId,
    update: { sessionUpdate: "config_option_update", configOptions: options },
  });
}

/**
 * A running session whose adapter advertises the model selector and sits on
 * `sonnet`, with the spawn events already drained so a test asserts only what
 * its own action emitted.
 */
async function spawnSwitchable(conversationId: string): Promise<{
  manager: Manager;
  acpSessionId: string;
  sent: AssistantEvent[];
}> {
  scriptedConfigOptions = [[modelOption("sonnet")]];
  const manager = new AcpSessionManager(5);
  const sent: AssistantEvent[] = [];
  const { acpSessionId } = await manager.spawn(
    "agent-model",
    { command: "echo", args: ["hi"] },
    "task",
    "/tmp",
    conversationId,
    (msg) => sent.push(msg),
  );
  sent.length = 0;
  return { manager, acpSessionId, sent };
}

/** Resolves once the manager has dispatched `count` `setConfigOption` calls. */
async function waitForConfigOptionCalls(count: number): Promise<void> {
  while (setConfigOptionCalls.length < count) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("AcpSessionManager: unsolicited model updates", () => {
  test("a model changed from the transcript updates state and publishes", async () => {
    const { manager, acpSessionId, sent } = await spawnSwitchable("conv-typed");

    await emitConfigOptions(manager, acpSessionId, [modelOption("opus")]);

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.model).toBe("opus");
    expect(state.modelRevision).toBe(2);
    expect(sent).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId,
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 2,
        model: "opus",
        availableModels: MODEL_OPTION_MODELS,
      },
    ]);
    // Reporting is not choosing: the adapter is never asked to set it back.
    expect(setConfigOptionCalls).toEqual([]);
  });

  test("a selector that disappears clears the model, the options, and the picker", async () => {
    const { manager, acpSessionId, sent } =
      await spawnSwitchable("conv-dropped");

    await emitConfigOptions(manager, acpSessionId, [nonModelOption()]);

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.model).toBeUndefined();
    expect(state.availableModels).toEqual([]);
    expect(sent).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId,
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 2,
        availableModels: [],
      },
    ]);
    expect(setConfigOptionCalls).toEqual([]);
  });

  test("an update repeating the current model still publishes", async () => {
    const { manager, acpSessionId, sent } =
      await spawnSwitchable("conv-unchanged");

    await emitConfigOptions(manager, acpSessionId, [modelOption("sonnet")]);

    expect(sent.map((e) => e.type)).toEqual(["acp_session_model_update"]);
  });

  test("a notification after the session went terminal changes nothing", async () => {
    const { manager, acpSessionId, sent } =
      await spawnSwitchable("conv-terminal");
    const handler = clientHandlerFor(manager, acpSessionId);
    await manager.cancel(acpSessionId);
    sent.length = 0;

    await handler.sessionUpdate({
      sessionId: "proto-agent-model",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [modelOption("opus")],
      },
    });

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.status).toBe("cancelled");
    expect(state.model).toBe("sonnet");
    expect(sent).toEqual([]);
  });

  test("a selector appearing mid-run publishes the picker", async () => {
    scriptedConfigOptions = [[nonModelOption()]];
    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const { acpSessionId } = await manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-selector-midrun",
      (msg) => sent.push(msg),
    );
    expect(sent.map((e) => e.type)).toEqual(["acp_session_spawned"]);
    sent.length = 0;

    await emitConfigOptions(manager, acpSessionId, [modelOption("opus")]);

    const state = requireSessionStatus(manager, acpSessionId);
    expect(sent).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId,
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 1,
        model: "opus",
        availableModels: MODEL_OPTION_MODELS,
      },
    ]);
  });

  test("a selector announced during session/new survives a response that omits it", async () => {
    // The adapter answers session/new with no config options at all.
    scriptedConfigOptions = [[]];
    setConfigOptionResult = [modelOption("opus")];
    let release = () => {};
    createSessionGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const spawning = manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"], model: "opus" },
      "task",
      "/tmp",
      "conv-open-race",
      (msg: AssistantEvent) => sent.push(msg),
    );
    const acpSessionId = manager.getStatus()[0].id;

    // The adapter announces its selector while session/new is still open.
    await emitConfigOptions(manager, acpSessionId, [modelOption("sonnet")]);
    release();
    await spawning;

    // The selector is still there for the agent's own model to be pinned
    // through, and the picker still reaches the client after the spawn.
    expect(setConfigOptionCalls).toEqual([
      { sessionId: "proto-agent-model", configId: "model", value: "opus" },
    ]);
    expect(requireSessionStatus(manager, acpSessionId).model).toBe("opus");
    expect(sent.map((e) => e.type)).toEqual([
      "acp_session_model_update",
      "acp_session_spawned",
      "acp_session_model_update",
    ]);
    expect(sent[2]).toMatchObject({
      model: "opus",
      availableModels: MODEL_OPTION_MODELS,
    });
  });

  test("an opening response naming a selector outranks one announced mid-call", async () => {
    scriptedConfigOptions = [[modelOption("opus")]];
    let release = () => {};
    createSessionGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const manager = new AcpSessionManager(5);
    const sent: AssistantEvent[] = [];
    const spawning = manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-open-response",
      (msg: AssistantEvent) => sent.push(msg),
    );
    const acpSessionId = manager.getStatus()[0].id;

    await emitConfigOptions(manager, acpSessionId, [modelOption("sonnet")]);
    release();
    await spawning;

    // Nothing was requested and the response says the session is on opus, so
    // the adapter is never asked to change.
    expect(requireSessionStatus(manager, acpSessionId).model).toBe("opus");
    expect(setConfigOptionCalls).toEqual([]);
    expect(sent[sent.length - 1]).toMatchObject({
      type: "acp_session_model_update",
      model: "opus",
      availableModels: MODEL_OPTION_MODELS,
    });
  });
});

describe("AcpSessionManager: a resumed id and the process it replaced", () => {
  /**
   * A cancel frees the id, so a resume can register a fresh entry under it
   * while the stopped spawn's pin is still open. Everything the old process
   * says after that reaches the manager through the old entry's own closures,
   * and those closures own nothing the replacement holds: not its state, not
   * its ring buffer, not its clients.
   */
  test("late frames from the replaced process touch nothing the replacement owns", async () => {
    scriptedConfigOptions = [[modelOption("sonnet")]];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    setConfigOptionResponder = async () => {
      await held;
      // The withdrawal a vanished selector publishes, which is the frame that
      // would otherwise go out over the replacement's id.
      return [];
    };

    const manager = new AcpSessionManager(5);
    const controller = new AbortController();
    const sent: AssistantEvent[] = [];
    const spawned = manager.spawn(
      "agent-model",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-replaced",
      (msg) => sent.push(msg),
      { model: "opus" },
      { signal: controller.signal },
    );
    await waitForConfigOptionCalls(1);
    const acpSessionId = manager.getActiveAndPendingIds()[0]!;
    const oldHandler = clientHandlerFor(manager, acpSessionId);

    // The user stops the turn and a resume takes the id over, both while the
    // pin's round trip is still open.
    controller.abort();
    const internals = manager;
    const replacement = internals["registerSession"]({
      acpSessionId,
      agentId: "agent-model",
      agentConfig: { command: "echo", args: ["hi"] },
      parentConversationId: "conv-resumed",
      cwd: "/tmp",
      startedAt: Date.now(),
      sendToCadet: () => {},
    });
    replacement.state.status = "running";
    sent.length = 0;

    release();
    await expect(spawned).rejects.toThrow();

    // The old adapter goes on talking: a model change typed into its
    // transcript, then a message chunk.
    await oldHandler.sessionUpdate({
      sessionId: "proto-agent-model",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [modelOption("haiku")],
      },
    });
    await oldHandler.sessionUpdate({
      sessionId: "proto-agent-model",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "from the old process" },
      },
    });

    // The replacement is on nothing the old process said, and its buffer and
    // its clients heard none of it.
    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.parentConversationId).toBe("conv-resumed");
    expect(state.model).toBeUndefined();
    expect(state.availableModels).toBeUndefined();
    expect(internals["eventBuffers"].get(acpSessionId)).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("AcpSessionManager — latestUsage tracking", () => {
  const noopSend = () => {};

  test("records latestUsage from a usage_update on the session state", async () => {
    const manager = new AcpSessionManager(5);

    const { acpSessionId } = await manager.spawn(
      "agent-usage",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-parent",
      noopSend,
    );

    const handler = clientHandlerFor(manager, acpSessionId);
    expect(handler).toBeDefined();

    await handler.sessionUpdate({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 1200,
        size: 200000,
        cost: { amount: 0.42, currency: "USD" },
      },
    });

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.latestUsage).toEqual({
      usedTokens: 1200,
      contextSize: 200000,
      costAmount: 0.42,
      costCurrency: "USD",
    });
  });

  test("latestUsage omits cost fields when usage_update carries no cost", async () => {
    const manager = new AcpSessionManager(5);

    const { acpSessionId } = await manager.spawn(
      "agent-usage-nocost",
      { command: "echo", args: ["hi"] },
      "task",
      "/tmp",
      "conv-parent",
      noopSend,
    );

    const handler = clientHandlerFor(manager, acpSessionId);
    await handler.sessionUpdate({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 50,
        size: 100,
      },
    });

    const state = requireSessionStatus(manager, acpSessionId);
    expect(state.latestUsage).toEqual({
      usedTokens: 50,
      contextSize: 100,
      costAmount: undefined,
      costCurrency: undefined,
    });
  });
});

const eventLogSchema = z.array(AcpSessionUpdateEventSchema);

/**
 * Builds a manager with a fake session pre-injected and returns the handles
 * needed to drive terminal transitions in tests.
 */
function buildSessionWithFakeProcess(opts: {
  id: string;
  agentId: string;
  protocolSessionId: string;
  parentConversationId: string;
  cwd?: string;
  task?: string;
  parentToolUseId?: string;
  latestUsage?: AcpUsageSnapshot;
}): {
  manager: Manager;
  resolvePrompt: (v: Awaited<ReturnType<AcpAgentProcess["prompt"]>>) => void;
  rejectPrompt: (e: Error) => void;
  emitUpdate: (update: AcpSessionUpdateEvent) => void;
} {
  const manager = new AcpSessionManager(1);
  const sent: AssistantEvent[] = [];
  const sendToCadet = (msg: AssistantEvent) => sent.push(msg);

  type PromptResolution = Awaited<ReturnType<AcpAgentProcess["prompt"]>>;
  let resolvePrompt!: (v: PromptResolution) => void;
  let rejectPrompt!: (e: Error) => void;
  const promptPromise = new Promise<PromptResolution>((res, rej) => {
    resolvePrompt = res;
    rejectPrompt = rej;
  });

  const fakeProcess = new AcpAgentProcess(
    opts.agentId,
    { command: "claude-agent-acp", args: [] },
    () => {
      throw new Error("The persistence test does not start an ACP process");
    },
  );
  fakeProcess.prompt = () => promptPromise;

  // Match spawn()'s wiring: pre-create the buffer and route emitted updates
  // through the wrapped sender so appendToBuffer fires for each event.
  const sessions = manager["sessions"];
  manager["eventBuffers"].set(opts.id, []);

  const wrappedSend = (msg: AssistantEvent) => {
    if (msg.type === "acp_session_update") {
      manager["appendToBuffer"](opts.id, msg);
    }
    sendToCadet(msg);
  };

  const clientHandler = new CadetAcpClientHandler(
    opts.id,
    wrappedSend,
    opts.parentConversationId,
  );

  const entry: Parameters<Manager["firePromptInBackground"]>[1] = {
    process: fakeProcess,
    state: {
      id: opts.id,
      agentId: opts.agentId,
      parentConversationId: opts.parentConversationId,
      acpSessionId: opts.protocolSessionId,
      status: "running",
      startedAt: Date.now(),
      task: opts.task,
      parentToolUseId: opts.parentToolUseId,
      latestUsage: opts.latestUsage,
    },
    clientHandler,
    sendToCadet: wrappedSend,
    currentPrompt: null,
    parentConversationId: opts.parentConversationId,
    cwd: opts.cwd ?? "/tmp",
    command: "claude-agent-acp",
  };
  sessions.set(opts.id, entry);

  // Fire the prompt via the private method, matching spawn()'s wiring.
  const bgPromise = manager["firePromptInBackground"](
    opts.id,
    entry,
    opts.protocolSessionId,
    "do work",
  );
  entry.currentPrompt = bgPromise;

  // Helper that pushes an update through the wrapped sender — exactly
  // matching what CadetAcpClientHandler.sessionUpdate does.
  const emitUpdate = (update: AcpSessionUpdateEvent) => {
    wrappedSend(update);
  };

  return {
    manager,
    resolvePrompt,
    rejectPrompt,
    emitUpdate,
  };
}

describe("AcpSessionManager — terminal persistence", () => {
  test("persists a row with the buffered event log on completion and drops the buffer", async () => {
    const id = "session-complete-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-X",
      protocolSessionId: "proto-X",
      parentConversationId: "conv-1",
    });

    // Emit a few wire-shaped updates before the prompt resolves.
    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "agent_message_chunk",
      content: "hello",
    });
    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "tool_call",
      toolCallId: "tc-1",
      toolTitle: "Read file",
      toolKind: "read",
      toolStatus: "running",
      locations: [
        { path: "/repo/src/main.ts", line: 7 },
        { path: "/repo/README.md" },
      ],
    });
    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "tool_call_update",
      toolCallId: "tc-1",
      toolStatus: "completed",
    });

    // Drive completion. Yield twice to flush the .then() and the
    // subsequent persist call queued behind it.
    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("completed");
    expect(row!.stop_reason).toBe("end_turn");
    expect(row!.agent_id).toBe("agent-X");
    expect(row!.acp_session_id).toBe("proto-X");
    expect(row!.parent_conversation_id).toBe("conv-1");
    expect(row!.completed_at).not.toBeNull();
    expect(row!.error).toBeNull();

    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log).toHaveLength(3);
    expect(log[0]).toMatchObject({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "agent_message_chunk",
      content: "hello",
    });
    expect(log[1]).toMatchObject({
      updateType: "tool_call",
      toolCallId: "tc-1",
    });
    // locations[] survives persistence so the route round-trips it for
    // history rehydration (the live SSE path already forwards it).
    expect(log[1]!.locations).toEqual([
      { path: "/repo/src/main.ts", line: 7 },
      { path: "/repo/README.md" },
    ]);
    expect(log[2]).toMatchObject({
      updateType: "tool_call_update",
      toolCallId: "tc-1",
      toolStatus: "completed",
    });

    // Buffer entry is dropped after persistence.
    const eventBuffers = handles.manager["eventBuffers"];
    expect(eventBuffers.has(id)).toBe(false);
  });

  test("persists tool_call rawInput/rawOutput verbatim through the event log", async () => {
    const id = "session-raw-io-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-raw",
      protocolSessionId: "proto-raw",
      parentConversationId: "conv-raw",
    });

    const rawInput = { command: "ls -la", args: ["-la"] };
    const rawOutput = "total 0\ndrwxr-xr-x  2 user  staff  64 .";

    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "tool_call",
      toolCallId: "tc-raw",
      toolTitle: "Run command",
      toolKind: "execute",
      toolStatus: "running",
      rawInput,
    });
    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "tool_call_update",
      toolCallId: "tc-raw",
      toolStatus: "completed",
      rawOutput,
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log).toHaveLength(2);
    expect(log[0]!.rawInput).toEqual(rawInput);
    expect(log[1]!.rawOutput).toBe(rawOutput);
  });

  test("persists status='failed' with the error message on prompt rejection", async () => {
    const id = "session-failed-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-Y",
      protocolSessionId: "proto-Y",
      parentConversationId: "conv-2",
    });

    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "agent_message_chunk",
      content: "before crash",
    });

    handles.rejectPrompt(new Error("agent died"));
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("failed");
    expect(row!.error).toBe("agent died");
    expect(row!.stop_reason).toBeNull();

    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      updateType: "agent_message_chunk",
      content: "before crash",
    });
  });

  test("buffer caps event count at 200 — 300 emitted events => 200 persisted", async () => {
    const id = "session-cap-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-Z",
      protocolSessionId: "proto-Z",
      parentConversationId: "conv-3",
    });

    for (let i = 0; i < 300; i++) {
      handles.emitUpdate({
        type: "acp_session_update",
        acpSessionId: id,
        updateType: "agent_message_chunk",
        content: `chunk-${i}`,
      });
    }

    // Verify in-memory buffer is bounded before persistence.
    const eventBuffers = handles.manager["eventBuffers"];
    expect(eventBuffers.get(id)?.length).toBe(200);

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log).toHaveLength(200);
    // Oldest events were evicted — the persisted log contains the last 200.
    expect(log[0].content).toBe("chunk-100");
    expect(log[199].content).toBe("chunk-299");
  });

  test("buffer caps aggregate JSON size at 256 KB", async () => {
    const id = "session-bytes-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-B",
      protocolSessionId: "proto-B",
      parentConversationId: "conv-bytes",
    });

    // Each event is ~5 KB of payload — 80 events => ~400 KB, well past the
    // 256 KB byte cap. Persisted log should be smaller than 80.
    const heavyPayload = "x".repeat(5000);
    for (let i = 0; i < 80; i++) {
      handles.emitUpdate({
        type: "acp_session_update",
        acpSessionId: id,
        updateType: "agent_message_chunk",
        content: heavyPayload,
      });
    }

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log.length).toBeLessThan(80);
    expect(log.length).toBeGreaterThan(0);
    // Persisted JSON must respect the 256 KB cap (allowing a small margin
    // for the surrounding `[…]` and inter-element commas).
    expect(row!.event_log_json.length).toBeLessThan(256 * 1024 + 1024);
  });

  test("persists the spawn cwd on terminal transition", async () => {
    const id = "session-cwd-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-cwd",
      protocolSessionId: "proto-cwd",
      parentConversationId: "conv-cwd",
      cwd: "/Users/me/projects/widget",
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.cwd).toBe("/Users/me/projects/widget");
  });

  test("persists task, parentToolUseId, and the latest usage snapshot on terminal transition", async () => {
    const id = "session-usage-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-usage",
      protocolSessionId: "proto-usage",
      parentConversationId: "conv-usage",
      task: "Summarize the report",
      parentToolUseId: "tool-use-123",
      latestUsage: {
        usedTokens: 4200,
        contextSize: 200_000,
        costAmount: 0.0123,
        costCurrency: "USD",
      },
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.task).toBe("Summarize the report");
    expect(row!.parent_tool_use_id).toBe("tool-use-123");
    expect(row!.used_tokens).toBe(4200);
    expect(row!.context_size).toBe(200_000);
    expect(row!.cost_amount).toBe(0.0123);
    expect(row!.cost_currency).toBe("USD");
  });

  test("persists NULL usage columns when latestUsage is undefined", async () => {
    const id = "session-no-usage-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-no-usage",
      protocolSessionId: "proto-no-usage",
      parentConversationId: "conv-no-usage",
      task: "Do work without usage",
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.task).toBe("Do work without usage");
    expect(row!.parent_tool_use_id).toBeNull();
    expect(row!.used_tokens).toBeNull();
    expect(row!.context_size).toBeNull();
    expect(row!.cost_amount).toBeNull();
    expect(row!.cost_currency).toBeNull();
    expect(row!.input_tokens).toBeNull();
    expect(row!.output_tokens).toBeNull();
  });

  test("emits acp_session_usage and persists input/output tokens from PromptResponse.usage", async () => {
    const id = "session-io-usage-1";
    const sent: AssistantEvent[] = [];
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-io",
      protocolSessionId: "proto-io",
      parentConversationId: "conv-io",
      // A prior usage_update established the context-window gauge; the prompt
      // response only adds cumulative input/output token totals.
      latestUsage: { usedTokens: 1200, contextSize: 200_000 },
    });

    // Capture the usage event emitted at turn end.
    const captureSend = handles.manager["sessions"].get(id);
    const originalSend = captureSend!.sendToCadet;
    captureSend!.sendToCadet = (msg: AssistantEvent) => {
      sent.push(msg);
      originalSend(msg);
    };

    handles.resolvePrompt({
      stopReason: "end_turn",
      usage: { inputTokens: 5000, outputTokens: 800, totalTokens: 5800 },
    });
    await Promise.resolve();
    await Promise.resolve();

    const usageEvent = sent.find((m) => m.type === "acp_session_usage");
    expect(usageEvent).toMatchObject({
      type: "acp_session_usage",
      acpSessionId: id,
      inputTokens: 5000,
      outputTokens: 800,
      usedTokens: 1200,
      contextSize: 200_000,
    });

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.input_tokens).toBe(5000);
    expect(row!.output_tokens).toBe(800);
    // Context-window gauge from the prior usage_update is preserved.
    expect(row!.used_tokens).toBe(1200);
    expect(row!.context_size).toBe(200_000);
  });

  test("does not emit usage or write token columns when PromptResponse carries no usage", async () => {
    const id = "session-io-no-usage-1";
    const sent: AssistantEvent[] = [];
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-io-none",
      protocolSessionId: "proto-io-none",
      parentConversationId: "conv-io-none",
    });

    const entry = handles.manager["sessions"].get(id);
    const originalSend = entry!.sendToCadet;
    entry!.sendToCadet = (msg: AssistantEvent) => {
      sent.push(msg);
      originalSend(msg);
    };

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    expect(sent.find((m) => m.type === "acp_session_usage")).toBeUndefined();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.input_tokens).toBeNull();
    expect(row!.output_tokens).toBeNull();
  });

  test("legacy rows without a cwd read back as null", () => {
    insertHistoryRow({
      id: "legacy-row-1",
      agentId: "agent-legacy",
      acpSessionId: "proto-legacy",
      parentConversationId: "conv-legacy",
      startedAt: 1000,
      completedAt: null,
      status: "completed",
      stopReason: null,
      cwd: null,
    });

    const row = readHistoryRow("legacy-row-1");
    expect(row).not.toBeNull();
    expect(row!.cwd).toBeNull();
  });

  test("upserts over a pre-existing row with the same id (resumed runs)", async () => {
    const id = "session-upsert-1";
    // Simulate the row left behind by the original run that a resumed run
    // reuses the id of.
    insertHistoryRow({
      id,
      agentId: "agent-up",
      acpSessionId: "proto-up",
      parentConversationId: "conv-up",
      startedAt: 1000,
      completedAt: 2000,
      status: "cancelled",
      stopReason: "daemon_restarted",
      eventLogJson: '[{"old":true}]',
      cwd: "/old/cwd",
    });

    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-up",
      protocolSessionId: "proto-up",
      parentConversationId: "conv-up",
      cwd: "/new/cwd",
    });

    handles.emitUpdate({
      type: "acp_session_update",
      acpSessionId: id,
      updateType: "agent_message_chunk",
      content: "from the resumed run",
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const rowCount = getDb()
      .select({ total: count() })
      .from(acpSessionHistory)
      .where(eq(acpSessionHistory.id, id))
      .get();
    expect(rowCount?.total).toBe(1);

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("completed");
    expect(row!.stop_reason).toBe("end_turn");
    expect(row!.cwd).toBe("/new/cwd");
    const log = eventLogSchema.parse(JSON.parse(row!.event_log_json));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ content: "from the resumed run" });
  });

  test("persists empty event log when no updates were emitted", async () => {
    const id = "session-empty-1";
    const handles = buildSessionWithFakeProcess({
      id,
      agentId: "agent-empty",
      protocolSessionId: "proto-empty",
      parentConversationId: "conv-empty",
    });

    handles.resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow(id);
    expect(row).not.toBeNull();
    expect(row!.event_log_json).toBe("[]");
    expect(row!.status).toBe("completed");
  });
});

function insertRow(opts: {
  id: string;
  status: "running" | "initializing" | "completed" | "failed" | "cancelled";
  stopReason?: string | null;
  completedAt?: number | null;
}) {
  insertHistoryRow({ completedAt: null, stopReason: null, ...opts });
}

describe("AcpSessionManager — startup cleanup", () => {
  test("Assistant startup reconciles stale sessions and releases the singleton on stop", async () => {
    const { startAcpSessionManager, getAcpSessionManager } =
      await import("./index.js");
    insertRow({ id: "daemon-start", status: "running" });
    const stop = startAcpSessionManager();
    const sessions = getAcpSessionManager();
    expect(readHistoryRow("daemon-start")?.stop_reason).toBe(
      "daemon_restarted",
    );
    stop();
    const stopNext = startAcpSessionManager();
    expect(getAcpSessionManager()).not.toBe(sessions);
    stopNext();
  });

  test("flips a 'running' row to cancelled+daemon_restarted on construction", () => {
    insertRow({ id: "stale-running-1", status: "running" });

    new AcpSessionManager(1);

    const row = readHistoryRow("stale-running-1");
    expect(row).not.toBeNull();
    expect(row!.status).toBe("cancelled");
    expect(row!.stop_reason).toBe("daemon_restarted");
    expect(row!.completed_at).not.toBeNull();
  });

  test("flips an 'initializing' row to cancelled+daemon_restarted on construction", () => {
    insertRow({ id: "stale-init-1", status: "initializing" });

    new AcpSessionManager(1);

    const row = readHistoryRow("stale-init-1");
    expect(row).not.toBeNull();
    expect(row!.status).toBe("cancelled");
    expect(row!.stop_reason).toBe("daemon_restarted");
  });

  test("leaves terminal-status rows untouched", () => {
    insertRow({
      id: "completed-1",
      status: "completed",
      stopReason: "end_turn",
      completedAt: 2000,
    });
    insertRow({
      id: "failed-1",
      status: "failed",
      completedAt: 2000,
    });
    insertRow({
      id: "cancelled-1",
      status: "cancelled",
      stopReason: "user_cancelled",
      completedAt: 2000,
    });

    new AcpSessionManager(1);

    const completed = readHistoryRow("completed-1");
    expect(completed!.status).toBe("completed");
    expect(completed!.stop_reason).toBe("end_turn");
    expect(completed!.completed_at).toBe(2000);

    const failed = readHistoryRow("failed-1");
    expect(failed!.status).toBe("failed");
    expect(failed!.completed_at).toBe(2000);

    const cancelled = readHistoryRow("cancelled-1");
    expect(cancelled!.status).toBe("cancelled");
    // Pre-existing stop_reason is preserved — only stale running rows are
    // overwritten with `daemon_restarted`.
    expect(cancelled!.stop_reason).toBe("user_cancelled");
    expect(cancelled!.completed_at).toBe(2000);
  });

  test("is idempotent — second construction is a no-op", () => {
    insertRow({ id: "stale-running-2", status: "running" });

    new AcpSessionManager(1);

    const firstPass = readHistoryRow("stale-running-2");
    expect(firstPass!.status).toBe("cancelled");
    expect(firstPass!.stop_reason).toBe("daemon_restarted");
    const completedAtAfterFirst = firstPass!.completed_at!;

    // A second manager constructed on top of the same DB must not re-touch
    // rows that are already terminal.
    new AcpSessionManager(1);

    const secondPass = readHistoryRow("stale-running-2");
    expect(secondPass!.status).toBe("cancelled");
    expect(secondPass!.stop_reason).toBe("daemon_restarted");
    // The `completed_at` from the first pass must be preserved — if it
    // were rewritten on the second construction, we'd be lying about when
    // the session actually died.
    expect(secondPass!.completed_at).toBe(completedAtAfterFirst);
  });

  test("handles an empty table without error", () => {
    expect(() => new AcpSessionManager(1)).not.toThrow();
  });
});

const PERSISTED_EVENT: AcpSessionUpdateEvent = {
  type: "acp_session_update",
  acpSessionId: "resume-1",
  updateType: "agent_message_chunk",
  content: "original-run-chunk",
};

describe("AcpSessionManager.resumeFromHistory", () => {
  test("resumes via session/load with replay suppressed, then steers the loaded session", async () => {
    fakeCaps.loadSession = true;
    replayChunks = ["replayed-1", "replayed-2"];
    insertHistoryRow({
      id: "resume-1",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-1", (msg) => sent.push(msg));

    const fake = fakeInstances[0]!;
    expect(fake.spawnedCwd).toBe("/tmp/proj");
    expect(fake.loadSessionCalls).toEqual([
      { sessionId: "proto-old", cwd: "/tmp/proj" },
    ]);
    expect(fake.resumeSessionCalls).toEqual([]);

    // Replayed history was never forwarded to the sender; only the
    // spawned event went out.
    expect(sent.filter((m) => m.type === "acp_session_update")).toEqual([]);
    expect(sent).toEqual([
      {
        type: "acp_session_spawned",
        acpSessionId: "resume-1",
        agent: "claude",
        parentConversationId: "conv-1",
      },
    ]);

    // State reuses the row's identity and is running again.
    const state = requireSessionStatus(manager, "resume-1");
    expect(state).toMatchObject({
      id: "resume-1",
      agentId: "claude",
      acpSessionId: "proto-old",
      parentConversationId: "conv-1",
      status: "running",
      startedAt: 1234,
    });

    // Ring buffer was re-seeded from the persisted log only; the replay
    // never reached it.
    const buffer = manager["eventBuffers"].get("resume-1")!;
    expect(buffer.map((b) => b.update)).toEqual([PERSISTED_EVENT]);

    // Updates after the load flow normally (suppression ended).
    await fake.emitChunk("live-after-load");
    expect(sent.filter((m) => m.type === "acp_session_update")).toHaveLength(1);
    expect(manager["eventBuffers"].get("resume-1")).toHaveLength(2);

    // The agent receives the new prompt in the loaded session.
    await manager.steer("resume-1", "follow up please");
    expect(fake.promptCalls).toEqual([
      { sessionId: "proto-old", text: "follow up please" },
    ]);
  });

  test("live updates after resume continue seq past the persisted max", async () => {
    fakeCaps.resume = true;
    // Persisted log whose updates carry seq up to 4.
    const persisted: AcpSessionUpdateEvent[] = [
      { ...PERSISTED_EVENT, seq: 2 },
      { ...PERSISTED_EVENT, seq: 4 },
    ];
    insertHistoryRow({
      id: "resume-seq-1",
      eventLogJson: JSON.stringify(persisted),
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-seq-1", (msg) => sent.push(msg));

    const fake = fakeInstances[0]!;
    await fake.emitChunk("live-after-resume");

    // The first live update continues at 5 (max persisted seq + 1), not 1, so
    // the web client's highWaterMark de-dupe doesn't drop it.
    const liveUpdates = sent.filter(
      (m): m is AcpSessionUpdateEvent => m.type === "acp_session_update",
    );
    expect(liveUpdates).toHaveLength(1);
    expect(liveUpdates[0]!.seq).toBe(5);
  });

  test("prefers session/resume when advertised and never calls loadSession", async () => {
    fakeCaps.loadSession = true;
    fakeCaps.resume = true;
    insertHistoryRow({ id: "resume-2" });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("resume-2", () => {});

    const fake = fakeInstances[0]!;
    expect(fake.resumeSessionCalls).toEqual([
      { sessionId: "proto-old", cwd: "/tmp/proj" },
    ]);
    expect(fake.loadSessionCalls).toEqual([]);
    const state = requireSessionStatus(manager, "resume-2");
    expect(state.status).toBe("running");
  });

  test("legacy row with null cwd raises an actionable error", async () => {
    insertHistoryRow({ id: "legacy-1", cwd: null });

    const manager = new AcpSessionManager(4);
    await expect(
      manager.resumeFromHistory("legacy-1", () => {}),
    ).rejects.toThrow(/recorded before resume support/);
    expect(fakeInstances).toHaveLength(0);
  });

  test("missing row raises the spawn-style not-found error", async () => {
    const manager = new AcpSessionManager(4);
    await expect(manager.resumeFromHistory("nope-1", () => {})).rejects.toThrow(
      'ACP session "nope-1" not found',
    );
  });

  test("row with an empty protocol session id raises an actionable error", async () => {
    insertHistoryRow({ id: "no-proto-1", acpSessionId: "" });

    const manager = new AcpSessionManager(4);
    await expect(
      manager.resumeFromHistory("no-proto-1", () => {}),
    ).rejects.toThrow(/no protocol session id/);
  });

  test("agent without either capability errors and kills the process", async () => {
    insertHistoryRow({ id: "no-caps-1" });

    const manager = new AcpSessionManager(4);
    await expect(
      manager.resumeFromHistory("no-caps-1", () => {}),
    ).rejects.toThrow('ACP agent "claude" does not support session resume');

    const fake = fakeInstances[0]!;
    expect(fake.killed).toBe(true);
    expect(manager["sessions"].has("no-caps-1")).toBe(false);
    expect(manager["eventBuffers"].has("no-caps-1")).toBe(false);
  });

  test("re-resolves via resolveAgentWithAutoInstall: an already-installed real binary flows through resume", async () => {
    // resumeFromHistory resolves through resolveAgentWithAutoInstall. When the
    // adapter is already on PATH the resolver returns the real binary (a full
    // path here) with no install, and the SessionEntry tracks its basename for
    // resume-hint gating.
    fakeCaps.resume = true;
    insertHistoryRow({ id: "installed-resume-1" });
    resolveImpl = () => ({
      ok: true,
      agent: {
        command: "/usr/local/bin/claude-agent-acp",
        args: [],
      },
    });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("installed-resume-1", () => {});

    const fake = fakeInstances[0]!;
    expect(fake.config.command).toBe("/usr/local/bin/claude-agent-acp");
    expect(fake.resumeSessionCalls).toEqual([
      { sessionId: "proto-old", cwd: "/tmp/proj" },
    ]);
    // The SessionEntry command is the basename (resume hints gate on it).
    expect(manager["sessions"].get("installed-resume-1")!.command).toBe(
      "claude-agent-acp",
    );
  });

  test("missing adapter on resume: installs via sandboxed bun, then resumes against the real binary", async () => {
    // The adapter binary is missing but maps to an allowlisted package and
    // bun is present. resumeFromHistory must trigger the same one-time
    // sandboxed install as spawn, then resume against the now-installed real
    // binary, with the OAuth token injected only at spawn (never during the
    // install).
    fakeCaps.resume = true;
    insertHistoryRow({ id: "resume-install-1" });

    // Resolver: binary missing until the install flips `installed`, then the
    // real installed binary (a full path, as a global bin would resolve).
    let installed = false;
    resolveImpl = () =>
      installed
        ? {
            ok: true,
            agent: { command: "/usr/local/bin/claude-agent-acp", args: [] },
          }
        : {
            ok: false,
            reason: "binary_not_found",
            hint: "bun add -g @agentclientprotocol/claude-agent-acp",
            command: "claude-agent-acp",
          };
    which.setWhich({ bun: BUN_BIN });
    execScripts.set(BUN_ADD_KEY, {
      stdout: "",
      onCall: () => {
        installed = true;
      },
    });

    // Seed the secrets on the ambient env so we can assert they are stripped
    // from the installer env and only reappear at spawn time.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "should-not-leak";
    process.env.GEMINI_API_KEY = "should-not-leak-either";

    const manager = new AcpSessionManager(4);
    try {
      await manager.resumeFromHistory("resume-install-1", () => {});
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.GEMINI_API_KEY;
    }

    // The install ran via bun (never npm) in a sandboxed temp dir (NOT the
    // project dir), with the secrets stripped from its env.
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [command, args, options] = execFileMock.mock.calls[0];
    expect(command).toBe(BUN_BIN);
    expect(command).not.toBe("npm");
    expect(args).toEqual([
      "add",
      "--global",
      "@agentclientprotocol/claude-agent-acp@0.75.1",
    ]);
    const { cwd, env } = z
      .looseObject({
        cwd: z.string().optional(),
        env: z
          .looseObject({
            NODE_ENV: z.string().optional(),
            TZ: z.string().optional(),
          })
          .optional(),
      })
      .parse(options);
    expect(cwd).toBeDefined();
    expect(cwd!.startsWith(tmpdir())).toBe(true);
    expect(cwd).not.toBe(process.cwd());
    expect(cwd).toContain("cadet-acp-install-");
    expect(env!.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env!.GEMINI_API_KEY).toBeUndefined();

    // Resume then succeeded against the now-installed real binary.
    const fake = fakeInstances[0]!;
    expect(fake.config.command).toBe("/usr/local/bin/claude-agent-acp");
    expect(fake.resumeSessionCalls).toEqual([
      { sessionId: "proto-old", cwd: "/tmp/proj" },
    ]);
    expect(requireSessionStatus(manager, "resume-install-1").status).toBe(
      "running",
    );

    // prepareAgentEnv ran AFTER resolution, on the resolved real binary, and
    // injected the token at spawn time — the sole point the token is in scope.
    expect(prepareAgentEnvCommands).toEqual([
      "/usr/local/bin/claude-agent-acp",
    ]);
    expect(fake.config.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("should-not-leak");
  });

  test("install failure on resume surfaces the actionable error (no process spawned)", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "resume-install-fail-1" });
    resolveImpl = () => ({
      ok: false,
      reason: "binary_not_found",
      hint: "bun add -g @agentclientprotocol/claude-agent-acp",
      command: "claude-agent-acp",
    });
    which.setWhich({ bun: BUN_BIN });
    execScripts.set(BUN_ADD_KEY, { error: new Error("network is down") });

    const manager = new AcpSessionManager(4);
    const promise = manager.resumeFromHistory(
      "resume-install-fail-1",
      () => {},
    );
    await expect(promise).rejects.toThrow(/claude-agent-acp is not on PATH/);
    await expect(promise).rejects.toThrow(
      /auto-install failed: .*network is down/,
    );

    // The install was attempted via bun (never npm) but no child process
    // spawned, and the reservation was released.
    for (const call of execFileMock.mock.calls) {
      expect(call[0]).not.toBe("npm");
    }
    expect(fakeInstances).toHaveLength(0);
    expect(manager["pendingResumes"].size).toBe(0);
  });

  test("bun absent on resume surfaces the actionable install hint, attempts no install", async () => {
    insertHistoryRow({ id: "no-bin-1" });
    resolveImpl = () => ({
      ok: false,
      reason: "binary_not_found",
      hint: "bun add -g @agentclientprotocol/claude-agent-acp",
      command: "claude-agent-acp",
    });
    which.setWhich({}); // bun not on PATH (the beforeEach default, made explicit)

    const manager = new AcpSessionManager(4);
    await expect(
      manager.resumeFromHistory("no-bin-1", () => {}),
    ).rejects.toThrow(
      "claude-agent-acp is not on PATH. bun add -g @agentclientprotocol/claude-agent-acp",
    );
    expect(execFileMock).not.toHaveBeenCalled();
  });

  test("already-active id and concurrency limit reuse spawn's guards", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "active-1" });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("active-1", () => {});
    await expect(
      manager.resumeFromHistory("active-1", () => {}),
    ).rejects.toThrow('ACP session "active-1" is already active');

    const full = new AcpSessionManager(0);
    await expect(full.resumeFromHistory("active-1", () => {})).rejects.toThrow(
      /ACP concurrency limit reached \(max 0\)/,
    );
  });

  test("terminal persistence after a resumed run upserts the original row with the merged event log", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({
      id: "resume-up-1",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("resume-up-1", () => {});
    await manager.steer("resume-up-1", "continue the work");

    const fake = fakeInstances[0]!;
    expect(fake.promptCalls).toEqual([
      { sessionId: "proto-old", text: "continue the work" },
    ]);

    // A new update lands during the resumed run.
    await fake.emitChunk("resumed-run-chunk");

    // Drive the prompt to completion; yield twice to flush the .then()
    // and the persist call queued behind it.
    fake.resolvePrompt!({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    expect(countHistoryRows()).toBe(1);
    const row = readHistoryRow("resume-up-1")!;
    expect(row.status).toBe("completed");
    expect(row.stop_reason).toBe("end_turn");
    expect(row.started_at).toBe(1234);
    expect(row.cwd).toBe("/tmp/proj");

    const log = z
      .array(z.looseObject({ content: z.string().optional() }))
      .parse(JSON.parse(row.event_log_json));
    expect(log).toHaveLength(2);
    expect(log[0]!.content).toBe("original-run-chunk");
    expect(log[1]!.content).toBe("resumed-run-chunk");
  });

  test("re-terminate after a resume preserves the persisted task/parentToolUseId/usage when no fresh usage_update fires", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({
      id: "resume-meta-1",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
      task: "Summarize the report",
      parentToolUseId: "tool-use-123",
      usedTokens: 4200,
      contextSize: 200_000,
      costAmount: 0.0123,
      costCurrency: "USD",
    });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("resume-meta-1", () => {});
    await manager.steer("resume-meta-1", "keep going");

    const fake = fakeInstances[0]!;
    // No usage_update emitted during the resumed run.
    fake.resolvePrompt!({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow("resume-meta-1")!;
    expect(row.status).toBe("completed");
    // The metadata seeded from the prior row is re-persisted, not NULLed.
    expect(row.task).toBe("Summarize the report");
    expect(row.parent_tool_use_id).toBe("tool-use-123");
    expect(row.used_tokens).toBe(4200);
    expect(row.context_size).toBe(200_000);
    expect(row.cost_amount).toBe(0.0123);
    expect(row.cost_currency).toBe("USD");
  });

  test("re-terminate after a resume persists fresh usage from a usage_update during the resumed run", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({
      id: "resume-meta-2",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
      task: "Summarize the report",
      parentToolUseId: "tool-use-123",
      usedTokens: 4200,
      contextSize: 200_000,
      costAmount: 0.0123,
      costCurrency: "USD",
    });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("resume-meta-2", () => {});
    await manager.steer("resume-meta-2", "keep going");

    const fake = fakeInstances[0]!;
    // A fresh usage_update lands during the resumed run.
    await fake.emitUsage(9000, 200_000, 0.05);

    fake.resolvePrompt!({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    const row = readHistoryRow("resume-meta-2")!;
    // Task/parentToolUseId still carried from the seeded state; usage updated.
    expect(row.task).toBe("Summarize the report");
    expect(row.parent_tool_use_id).toBe("tool-use-123");
    expect(row.used_tokens).toBe(9000);
    expect(row.context_size).toBe(200_000);
    expect(row.cost_amount).toBe(0.05);
    expect(row.cost_currency).toBe("USD");
  });

  test("a resume with no configured model leaves the adapter on its own", async () => {
    fakeCaps.resume = true;
    resumeConfigOptions = [modelOption("default")];
    insertHistoryRow({ id: "resume-model-1" });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("resume-model-1", () => {});

    expect(setConfigOptionCalls).toEqual([]);
    expect(requireSessionStatus(manager, "resume-model-1").model).toBe(
      "default",
    );
  });

  test("a resume keeps the model the adapter restored from the session", async () => {
    fakeCaps.resume = true;
    // The bundled Claude profile names opus, but the reattached session was
    // running on sonnet and the adapter reports it back.
    resolveImpl = () => ({
      ok: true,
      agent: { command: "claude-agent-acp", args: [], model: "opus" },
    });
    resumeConfigOptions = [modelOption("sonnet")];
    insertHistoryRow({ id: "resume-model-2" });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-model-2", (msg) => sent.push(msg));

    expect(setConfigOptionCalls).toEqual([]);
    const state = requireSessionStatus(manager, "resume-model-2");
    expect(state.model).toBe("sonnet");
    expect(sent.map((m) => m.type)).toEqual([
      "acp_session_spawned",
      "acp_session_model_update",
    ]);
    expect(sent.filter((m) => m.type === "acp_session_model_update")).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId: "resume-model-2",
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 1,
        model: "sonnet",
        availableModels: MODEL_OPTION_MODELS,
      },
    ]);
  });

  test("a model named only by the load replay keeps the session off the re-pin", async () => {
    fakeCaps.loadSession = true;
    // The selector reaches the manager only through the replayed
    // notification: the load itself answers with no config options at all.
    replayConfigOptionUpdates = [[modelOption("sonnet")]];
    resumeConfigOptions = [];
    resolveImpl = () => ({
      ok: true,
      agent: { command: "claude-agent-acp", args: [], model: "opus" },
    });
    insertHistoryRow({ id: "resume-replay-only" });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-replay-only", (msg) =>
      sent.push(msg),
    );

    // The replay is the adapter reporting what the session came back on, so
    // the per-agent default has nothing to put right.
    expect(setConfigOptionCalls).toEqual([]);
    expect(requireSessionStatus(manager, "resume-replay-only").model).toBe(
      "sonnet",
    );
    const modelEvents = sent.filter(
      (m) => m.type === "acp_session_model_update",
    );
    expect(modelEvents.map((m) => m.model)).toEqual(["sonnet", "sonnet"]);
    expect(modelEvents[1]).toMatchObject({
      acpSessionId: "resume-replay-only",
      availableModels: MODEL_OPTION_MODELS,
    });
  });

  test("a re-pin answered without the selector withdraws the picker the replay announced", async () => {
    fakeCaps.loadSession = true;
    // The replay puts the selector in front of clients before the re-pin
    // runs, so the answer that drops it has something to correct. It names no
    // model, which is what leaves the ladder something to apply.
    replayConfigOptionUpdates = [[modelOptionWithoutCurrent()]];
    resumeConfigOptions = [];
    setConfigOptionResult = [nonModelOption()];
    resolveImpl = () => ({
      ok: true,
      agent: { command: "claude-agent-acp", args: [], model: "opus" },
    });
    insertHistoryRow({
      id: "resume-selector-gone",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-selector-gone", (msg) =>
      sent.push(msg),
    );

    const state = requireSessionStatus(manager, "resume-selector-gone");
    expect(state.model).toBeUndefined();
    expect(state.availableModels).toEqual([]);
    expect(sent.filter((m) => m.type === "acp_session_model_update")).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId: "resume-selector-gone",
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 1,
        availableModels: MODEL_OPTION_MODELS,
      },
      {
        type: "acp_session_model_update",
        acpSessionId: "resume-selector-gone",
        modelRevisionEpoch: state.modelRevisionEpoch!,
        modelRevision: 2,
        availableModels: [],
      },
    ]);
  });

  test("a re-pin the connection cannot carry tears the resume down", async () => {
    fakeCaps.resume = true;
    resumeConfigOptions = [modelOptionWithoutCurrent()];
    setConfigOptionResult = new Error("ACP connection closed");
    resolveImpl = () => ({
      ok: true,
      agent: { command: "claude-agent-acp", args: [], model: "opus" },
    });
    insertHistoryRow({
      id: "resume-pin-transport",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await expect(
      manager.resumeFromHistory("resume-pin-transport", (msg) =>
        sent.push(msg),
      ),
    ).rejects.toThrow("ACP connection closed");

    expect(sent.filter((m) => m.type === "acp_session_model_update")).toEqual(
      [],
    );
    expect(manager.getStatus()).toEqual([]);
  });

  test("a resume the adapter refuses to re-pin runs on the adapter's model", async () => {
    fakeCaps.resume = true;
    resumeConfigOptions = [modelOptionWithoutCurrent()];
    setConfigOptionResult = new AcpConfigOptionRefusedError(
      "Invalid value for config option model: opus",
    );
    resolveImpl = () => ({
      ok: true,
      agent: { command: "claude-agent-acp", args: [], model: "opus" },
    });
    insertHistoryRow({
      id: "resume-refused-model",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    await manager.resumeFromHistory("resume-refused-model", (msg) =>
      sent.push(msg),
    );

    // State and the published event name the model the run is really on, which
    // is whatever the adapter reported, never the one it refused.
    expect(
      requireSessionStatus(manager, "resume-refused-model").model,
    ).toBeUndefined();
    expect(sent.filter((m) => m.type === "acp_session_model_update")).toEqual([
      {
        type: "acp_session_model_update",
        acpSessionId: "resume-refused-model",
        modelRevisionEpoch: requireSessionStatus(
          manager,
          "resume-refused-model",
        ).modelRevisionEpoch!,
        modelRevision: 1,
        availableModels: MODEL_OPTION_MODELS,
      },
    ]);
  });

  test("concurrent resumes of the same id: one wins, the loser fails cleanly without leaking a process", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "race-1" });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    const [a, b] = await Promise.allSettled([
      manager.resumeFromHistory("race-1", (msg) => sent.push(msg)),
      manager.resumeFromHistory("race-1", (msg) => sent.push(msg)),
    ]);

    // Exactly one resume wins; the other fails the synchronous guard.
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = [a, b].find((result) => result.status === "rejected");
    if (!rejected) {
      throw new Error("Expected one resume to reject");
    }
    expect(String(rejected.reason)).toContain("is already active");

    // Only one child process was ever constructed and it is still alive
    // (the loser never got far enough to spawn-and-leak a second one).
    expect(fakeInstances).toHaveLength(1);
    expect(fakeInstances[0]!.killed).toBe(false);
    expect(requireSessionStatus(manager, "race-1").status).toBe("running");
    // Exactly one spawned event went out (single stream, not doubled).
    expect(sent.filter((m) => m.type === "acp_session_spawned")).toHaveLength(
      1,
    );
  });

  test("concurrent resumes of distinct ids cannot exceed maxConcurrent", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "cap-1" });
    insertHistoryRow({ id: "cap-2" });

    const manager = new AcpSessionManager(1);
    const [a, b] = await Promise.allSettled([
      manager.resumeFromHistory("cap-1", () => {}),
      manager.resumeFromHistory("cap-2", () => {}),
    ]);

    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = [a, b].find((result) => result.status === "rejected");
    if (!rejected) {
      throw new Error("Expected one resume to reject");
    }
    expect(String(rejected.reason)).toMatch(
      /ACP concurrency limit reached \(max 1\)/,
    );
    expect(fakeInstances).toHaveLength(1);
    expect(manager.getStatus()).toHaveLength(1);
  });

  test("getActiveAndPendingIds surfaces a resume still awaiting env prep", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "pending-vis-1" });
    let release!: () => void;
    prepareAgentEnvGate = new Promise((res) => {
      release = res;
    });

    const manager = new AcpSessionManager(4);
    const promise = manager.resumeFromHistory("pending-vis-1", () => {});

    // Mid-resume: no SessionEntry yet (getStatus throws not-found), but the
    // id must already be visible to the delete guards.
    expect(() => manager.getStatus("pending-vis-1")).toThrow(/not found/);
    expect(manager.getActiveAndPendingIds()).toEqual(["pending-vis-1"]);

    release();
    await promise;

    // After the resume lands the id comes from the sessions map and the
    // reservation is gone (no duplicate).
    expect(manager.getActiveAndPendingIds()).toEqual(["pending-vis-1"]);
    expect(manager["pendingResumes"].size).toBe(0);
  });

  test("dispose during prepareAgentEnv aborts the resume before any process spawns", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "dispose-1" });
    let release!: () => void;
    prepareAgentEnvGate = new Promise((res) => {
      release = res;
    });

    const manager = new AcpSessionManager(4);
    const promise = manager.resumeFromHistory("dispose-1", () => {});
    manager.dispose();
    release();

    await expect(promise).rejects.toThrow(/disposed/);
    // No child process was ever constructed on the disposed manager, and
    // the reservation was released.
    expect(fakeInstances).toHaveLength(0);
    expect(manager["pendingResumes"].size).toBe(0);
    expect(manager["sessions"].size).toBe(0);
    expect(manager["eventBuffers"].size).toBe(0);
  });

  test("cancel on a resumed session with no in-flight prompt persists and tears down", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({
      id: "idle-1",
      eventLogJson: JSON.stringify([PERSISTED_EVENT]),
    });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("idle-1", () => {});

    // No prompt is in flight, so cancel() itself must own the terminal
    // persistence + teardown (there is no prompt handler to do it).
    await manager.cancel("idle-1");

    expect(fakeInstances[0]!.killed).toBe(true);
    expect(manager["sessions"].has("idle-1")).toBe(false);
    expect(manager["eventBuffers"].has("idle-1")).toBe(false);

    const row = readHistoryRow("idle-1")!;
    expect(row.status).toBe("cancelled");
    expect(row.completed_at).not.toBeNull();
    // The re-seeded event log survived the cancel-side persistence.
    const log = z
      .array(z.looseObject({ content: z.string().optional() }))
      .parse(JSON.parse(row.event_log_json));
    expect(log).toHaveLength(1);
    expect(log[0]!.content).toBe("original-run-chunk");
  });
});

describe("AcpSessionManager.steerOrResume", () => {
  test("steers an in-memory session directly without a resume", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "sor-live-1" });

    const manager = new AcpSessionManager(4);
    await manager.resumeFromHistory("sor-live-1", () => {});
    expect(fakeInstances).toHaveLength(1);

    const result = await manager.steerOrResume(
      "sor-live-1",
      "go faster",
      () => {},
    );
    expect(result).toEqual({ resumed: false });
    // No second process was constructed.
    expect(fakeInstances).toHaveLength(1);
    expect(fakeInstances[0]!.promptCalls).toEqual([
      { sessionId: "proto-old", text: "go faster" },
    ]);
  });

  test("session not in memory: resumes from history and fires the instruction atomically", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "sor-resume-1" });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    const result = await manager.steerOrResume(
      "sor-resume-1",
      "continue the work",
      (msg) => sent.push(msg),
    );

    expect(result).toEqual({ resumed: true });
    const fake = fakeInstances[0]!;
    expect(fake.resumeSessionCalls).toEqual([
      { sessionId: "proto-old", cwd: "/tmp/proj" },
    ]);
    // The instruction prompt fired immediately after the resume - the
    // session never sat running-idle with no in-flight prompt.
    expect(fake.promptCalls).toEqual([
      { sessionId: "proto-old", text: "continue the work" },
    ]);
    expect(sent.filter((m) => m.type === "acp_session_spawned")).toHaveLength(
      1,
    );
  });

  test("missing history row keeps the typed not-found error", async () => {
    const manager = new AcpSessionManager(4);
    const promise = manager.steerOrResume("sor-missing-1", "go", () => {});
    await expect(promise).rejects.toBeInstanceOf(AcpSessionNotFoundError);
  });

  test("resume failure surfaces as AcpResumeError with the actionable hint", async () => {
    insertHistoryRow({ id: "sor-legacy-1", cwd: null });

    const manager = new AcpSessionManager(4);
    const promise = manager.steerOrResume("sor-legacy-1", "go", () => {});
    await expect(promise).rejects.toBeInstanceOf(AcpResumeError);
    await expect(promise).rejects.toThrow(/recorded before resume support/);
  });

  test("concurrent steerOrResume on the same id: the loser awaits the in-flight resume and steers", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "sor-race-1" });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    const [a, b] = await Promise.all([
      manager.steerOrResume("sor-race-1", "first instruction", (msg) =>
        sent.push(msg),
      ),
      manager.steerOrResume("sor-race-1", "second instruction", (msg) =>
        sent.push(msg),
      ),
    ]);

    // Neither caller got the misleading "already active" resume error;
    // both landed their instruction on the single resumed session.
    expect(a).toEqual({ resumed: true });
    expect(b).toEqual({ resumed: true });
    expect(fakeInstances).toHaveLength(1);
    const fake = fakeInstances[0]!;
    expect(fake.resumeSessionCalls).toHaveLength(1);
    expect(fake.promptCalls.map((c) => c.text).sort()).toEqual([
      "first instruction",
      "second instruction",
    ]);
    // Single spawned event: one resume happened, not two.
    expect(sent.filter((m) => m.type === "acp_session_spawned")).toHaveLength(
      1,
    );
    expect(requireSessionStatus(manager, "sor-race-1").status).toBe("running");
  });

  test("steerOrResume arriving in the initializing window awaits the in-flight resume and steers", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "sor-init-1" });
    let release!: () => void;
    resumeSessionGate = new Promise((res) => {
      release = res;
    });

    const manager = new AcpSessionManager(4);
    const sent: AssistantEvent[] = [];
    const first = manager.steerOrResume(
      "sor-init-1",
      "first instruction",
      (msg) => sent.push(msg),
    );

    // Advance microtasks until the first call's resume has registered its
    // SessionEntry but is still gated inside resumeSession: the session
    // exists in memory with status "initializing".
    while (!manager["sessions"].has("sor-init-1")) {
      await Promise.resolve();
    }
    expect(requireSessionStatus(manager, "sor-init-1").status).toBe(
      "initializing",
    );

    // A steerOrResume in this window previously rethrew the plain
    // "is not running (status: initializing)" error and dropped the
    // instruction. It must instead await the in-flight resume and retry.
    const second = manager.steerOrResume(
      "sor-init-1",
      "second instruction",
      (msg) => sent.push(msg),
    );
    // Let the second call hit the initializing steer failure and park on
    // the in-flight resume before releasing the gate.
    await Promise.resolve();
    await Promise.resolve();
    release();

    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ resumed: true });
    expect(b).toEqual({ resumed: true });

    // Exactly one process was constructed and one resume happened; both
    // instructions landed on the single resumed session after it settled.
    expect(fakeInstances).toHaveLength(1);
    const fake = fakeInstances[0]!;
    expect(fake.resumeSessionCalls).toHaveLength(1);
    expect(fake.promptCalls.map((c) => c.text).sort()).toEqual([
      "first instruction",
      "second instruction",
    ]);
    expect(sent.filter((m) => m.type === "acp_session_spawned")).toHaveLength(
      1,
    );
    expect(requireSessionStatus(manager, "sor-init-1").status).toBe("running");
  });

  test("post-resume steer failure tears the resumed session down instead of leaving it idle", async () => {
    fakeCaps.resume = true;
    insertHistoryRow({ id: "sor-fail-1" });

    const manager = new AcpSessionManager(4);
    promptThrowsSync = true;
    const promise = manager.steerOrResume("sor-fail-1", "go", () => {});
    await expect(promise).rejects.toBeInstanceOf(AcpResumeError);
    await expect(promise).rejects.toThrow("prompt transport dead");

    // The resumed session did not leak: process killed, maps cleared,
    // terminal row persisted.
    expect(fakeInstances[0]!.killed).toBe(true);
    expect(manager["sessions"].has("sor-fail-1")).toBe(false);
    expect(manager["eventBuffers"].has("sor-fail-1")).toBe(false);
    expect(readHistoryRow("sor-fail-1")!.status).toBe("cancelled");
  });
});
