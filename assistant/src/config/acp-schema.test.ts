/**
 * Covers the ACP config leaf that carries model selection, the per-agent
 * `model`. It is optional with no `.default()`, so an absent value must stay
 * absent after parsing: the bundled profile supplies the model a session
 * starts on, and a key materialized as `undefined` would shadow it.
 *
 * `command` is optional in the same shape, so an entry for a bundled id can
 * carry a model and nothing else; the record's own check keeps a command
 * required for every id that has no bundled profile to inherit one from.
 */

import { describe, expect, test } from "bun:test";

import { AcpAgentConfigSchema, AcpConfigSchema } from "./acp-schema.js";
import {
  DEFAULT_ACP_AGENT_PROFILES,
  DEFAULT_AGENT_NPM_PACKAGES,
} from "./acp-schema.js";

describe("AcpConfigSchema", () => {
  test("populates defaults for an empty config", () => {
    expect(AcpConfigSchema.parse({})).toEqual({
      maxConcurrentSessions: 4,
      agents: {},
    });
  });
});

describe("AcpConfigSchema agents", () => {
  test("a bundled id's entry may omit command and name only a model", () => {
    const parsed = AcpConfigSchema.parse({
      agents: { claude: { model: "sonnet" } },
    });

    expect(parsed.agents).toEqual({ claude: { args: [], model: "sonnet" } });
    expect("command" in parsed.agents.claude!).toBe(false);
  });

  test("an id with no bundled profile needs a command", () => {
    const result = AcpConfigSchema.safeParse({
      agents: { mine: { model: "sonnet" } },
    });

    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }
    expect(result.error.issues.map((issue) => issue.path)).toEqual([
      ["agents", "mine", "command"],
    ]);
    expect(result.error.issues[0]?.message).toContain("acp.agents.mine");
  });

  test("an id naming an Object.prototype member inherits no command", () => {
    expect(
      AcpConfigSchema.safeParse({ agents: { constructor: { model: "x" } } })
        .success,
    ).toBe(false);
  });
});

describe("AcpAgentConfigSchema", () => {
  test("round-trips a per-agent model override", () => {
    expect(
      AcpAgentConfigSchema.parse({
        command: "claude-agent-acp",
        model: "opus",
      }),
    ).toEqual({ command: "claude-agent-acp", args: [], model: "opus" });
  });

  test("leaves model unset when omitted, so a bundled profile's shows through", () => {
    const parsed = AcpAgentConfigSchema.parse({ command: "claude-agent-acp" });

    expect(parsed.model).toBeUndefined();
    expect("model" in parsed).toBe(false);
  });

  test("rejects a non-string model", () => {
    expect(
      AcpAgentConfigSchema.safeParse({ command: "claude-agent-acp", model: 3 })
        .success,
    ).toBe(false);
  });
});

describe("DEFAULT_ACP_AGENT_PROFILES", () => {
  test("ships exactly the expected agent ids", () => {
    expect(Object.keys(DEFAULT_ACP_AGENT_PROFILES).sort()).toEqual([
      "claude",
      "codex",
    ]);
  });

  test("claude profile uses the @agentclientprotocol adapter binary on opus", () => {
    expect(DEFAULT_ACP_AGENT_PROFILES.claude).toEqual({
      command: "claude-agent-acp",
      args: [],
      description: "Claude Code (via @agentclientprotocol/claude-agent-acp)",
      model: "opus",
    });
  });

  test("codex profile uses the @agentclientprotocol adapter binary", () => {
    // No model: Codex aliases are its own, so the adapter's default stands.
    expect(DEFAULT_ACP_AGENT_PROFILES.codex).toEqual({
      command: "codex-acp",
      args: [],
      description: "OpenAI Codex CLI (via @agentclientprotocol/codex-acp)",
    });
  });

  test("is deeply frozen so mutation throws in strict mode", () => {
    expect(Object.isFrozen(DEFAULT_ACP_AGENT_PROFILES)).toBe(true);
    for (const profile of Object.values(DEFAULT_ACP_AGENT_PROFILES)) {
      expect(Object.isFrozen(profile)).toBe(true);
      // `args` arrays must also be frozen — `Object.freeze` is shallow, so
      // an unfrozen `args` would let one caller silently corrupt every other
      // read of the shared default via `.push(...)` / `.splice(...)`.
      expect(Object.isFrozen(profile.args)).toBe(true);
    }
  });
});

describe("DEFAULT_AGENT_NPM_PACKAGES", () => {
  test("is keyed by command name with the canonical npm package", () => {
    expect(DEFAULT_AGENT_NPM_PACKAGES).toEqual({
      "claude-agent-acp": "@agentclientprotocol/claude-agent-acp@0.75.1",
      "codex-acp": "@agentclientprotocol/codex-acp@1.10.0",
    });
  });

  test("every package spec pins an exact version", () => {
    // A bare name would let a clean install resolve whatever npm calls
    // latest, which is what the repo's pinning rule exists to prevent.
    for (const spec of Object.values(DEFAULT_AGENT_NPM_PACKAGES)) {
      expect(spec).toMatch(/^@?[^@]+@\d+\.\d+\.\d+$/);
    }
  });

  test("every default profile's command has a matching npm package", () => {
    for (const profile of Object.values(DEFAULT_ACP_AGENT_PROFILES)) {
      expect(DEFAULT_AGENT_NPM_PACKAGES[profile.command]).toBeDefined();
    }
  });

  test("is frozen at runtime so mutation throws in strict mode", () => {
    expect(Object.isFrozen(DEFAULT_AGENT_NPM_PACKAGES)).toBe(true);
  });
});
