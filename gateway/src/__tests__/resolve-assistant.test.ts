import { describe, test, expect } from "bun:test";
import { LOCAL_ASSISTANT_ID } from "../assistant-id.js";
import { resolveAssistant, isRejection } from "../routing/resolve-assistant.js";

describe("resolveAssistant", () => {
  test("resolves to the local assistant for any routable identity", () => {
    const result = resolveAssistant("99001", "55001");
    expect(isRejection(result)).toBe(false);
    if (!isRejection(result)) {
      expect(result.assistantId).toBe(LOCAL_ASSISTANT_ID);
      expect(result.routeSource).toBe("default");
    }
  });

  test("rejects a no-identity event", () => {
    // Fail-closed: an event with neither a conversation nor an actor id has
    // nothing to route on, so it must reject rather than fall through to the
    // local assistant. This is the only rejection resolveAssistant produces.
    for (const [conversationId, actorId] of [
      ["", ""],
      [undefined, undefined],
      ["", undefined],
      [undefined, ""],
    ] as const) {
      const result = resolveAssistant(conversationId, actorId);
      expect(isRejection(result)).toBe(true);
      if (isRejection(result)) {
        expect(result.reason).toContain("No routable identity");
      }
    }
  });

  test("still resolves when only one identity is present", () => {
    const byConversation = resolveAssistant("99001", undefined);
    expect(isRejection(byConversation)).toBe(false);
    if (!isRejection(byConversation)) {
      expect(byConversation.assistantId).toBe(LOCAL_ASSISTANT_ID);
    }

    const byActor = resolveAssistant(undefined, "55001");
    expect(isRejection(byActor)).toBe(false);
    if (!isRejection(byActor)) {
      expect(byActor.assistantId).toBe(LOCAL_ASSISTANT_ID);
    }
  });
});
