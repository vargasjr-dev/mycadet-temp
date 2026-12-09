import { describe, expect, test } from "bun:test";

import pino from "pino";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../api/index.js";
import type { ImageContent } from "../providers/types.js";
import {
  createEventHandlerState,
  type EventHandlerDeps,
  handleMaxTokensReached,
} from "./conversation-agent-loop-handlers.js";
import { selectFinalComputerUseScreenshotCandidate } from "./conversation-agent-loop-handlers.js";

describe("max tokens reached handler", () => {
  test("emits and stores an inline continuation card", () => {
    const sent: AssistantEvent[] = [];
    const ctx = asConversation({
      conversationId: "conv-1",
      surfaceState: new Map(),
      currentTurnSurfaces: [],
    });
    const deps: EventHandlerDeps = {
      ctx,
      onEvent: (msg: AssistantEvent) => sent.push(msg),
      reqId: "req-1",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "web",
        assistantMessageInterface: "web",
      },
      applyCompaction: async () => {},
    };

    handleMaxTokensReached(createEventHandlerState(), deps, {
      type: "max_tokens_reached",
      stopReason: "max_tokens",
    });

    const show = sent.find((msg) => msg.type === "ui_surface_show");
    expect(show).toBeDefined();
    if (!show || show.type !== "ui_surface_show") {
      return;
    }

    expect(show.surfaceType).toBe("card");
    expect(show.data?.title).toBe("Response limit reached");
    expect(show.actions?.[0]?.id).toBe("relay_prompt");
    expect(show.actions?.[0]?.data?.prompt).toContain("Continue");
    expect(show.actions?.[0]?.data?._completeSurface).toBe(true);
    expect(ctx.currentTurnSurfaces).toHaveLength(1);
    expect(ctx.surfaceState.has(show.surfaceId)).toBe(true);
  });
});

function screenshot(attachmentId: string): ImageContent {
  return {
    type: "image",
    source: {
      type: "workspace_ref",
      media_type: "image/png",
      attachmentId,
      sizeBytes: 10,
    },
  };
}

describe("final computer-use screenshot selection", () => {
  test("uses invocation order across interleaved results and skips screenshot-free calls", () => {
    const first = screenshot("first-image");
    const second = screenshot("second-image");
    const state = {
      computerUseToolUseIds: ["first", "second", "third"],
      computerUseToolNames: new Map([
        ["first", "computer_use_click"],
        ["second", "computer_use_scroll"],
        ["third", "computer_use_key"],
      ]),
      computerUseScreenshotBlocks: new Map([
        ["second", second],
        ["first", first],
      ]),
    };

    expect(selectFinalComputerUseScreenshotCandidate(state)).toEqual({
      toolName: "computer_use_scroll",
      block: second,
    });
  });

  test("fresh turn state has no screenshot candidate", () => {
    expect(
      selectFinalComputerUseScreenshotCandidate({
        computerUseToolUseIds: [],
        computerUseToolNames: new Map(),
        computerUseScreenshotBlocks: new Map(),
      }),
    ).toBeUndefined();
  });
});
