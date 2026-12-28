import { beforeEach, describe, expect, test } from "bun:test";

import type {
  ContentBlock,
  ImageContent,
  Message,
  PluginLogger,
  PostModelCallContext,
  StopContext,
} from "@mycadet/plugin-api";

import { useVisionFixture } from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const postModelCall = (await import("./post-model-call.js")).default;
const stop = (await import("./stop.js")).default;
const { resetVisionRecoveryStoreForTests, isVisionRecoveryAttempted } =
  await import("../src/recovery-state.js");

const VISION_ERROR_MESSAGE =
  "This model (glm-5p2) doesn't support image input. Remove the image or switch to a vision-capable model.";

const noopLogger: PluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

let imageSeq = 0;

/** A distinct inline image block per call, so the content-hash cache never collides across cases. */
function makeImage(): ImageContent {
  imageSeq += 1;
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: Buffer.from(`image-bytes-${imageSeq}`).toString("base64"),
    },
  };
}

function userMessage(...blocks: ContentBlock[]): Message {
  return { role: "user", content: blocks };
}

function makeCtx(
  overrides: Partial<PostModelCallContext> = {},
): PostModelCallContext {
  return {
    conversationId: "conv-vision",
    callSite: "mainAgent",
    content: [],
    messages: [],
    stopReason: null,
    decision: "stop",
    logger: noopLogger,
    broadcast: () => {},
    ...overrides,
  };
}

function nestedBlocks(block: ContentBlock) {
  if (block.type !== "tool_result" || !block.contentBlocks) {
    throw new Error("Expected a tool result with nested blocks");
  }
  return block.contentBlocks;
}

function makeStopCtx(): StopContext {
  return {
    conversationId: "conv-vision",
    messages: [],
    exitReason: "no_tool_calls",
    logger: noopLogger,
    broadcast: () => {},
  };
}

beforeEach(() => {
  resetVisionRecoveryStoreForTests();

  fixture.configure({
    profiles: [
      {
        key: "vision-profile",
        label: "Vision profile",
        description: null,
        isActive: false,
        isDisabled: false,
        isMix: false,
      },
    ],
  });
  fixture.configure({ visionProfiles: new Set(["vision-profile"]) });
});

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("image-fallback post-model-call vision recovery", () => {
  test("captions history images and retries on a vision-not-supported rejection", async () => {
    const messages = [
      userMessage({ type: "text", text: "look at this" }, makeImage()),
    ];
    const ctx = makeCtx({ messages, error: new Error(VISION_ERROR_MESSAGE) });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("continue");
    const blocks = ctx.messages[0].content;
    expect(blocks.some((b) => b.type === "image")).toBe(false);
    const captioned = blocks.find(
      (b) => b.type === "text" && b.text.includes("[Image auto-described"),
    );
    expect(captioned).toBeDefined();
    expect(isVisionRecoveryAttempted("conv-vision")).toBe(true);
  });

  test("captions images nested in tool_result contentBlocks", async () => {
    const messages = [
      userMessage({
        type: "tool_result",
        tool_use_id: "tu-1",
        content: "screenshot taken",
        contentBlocks: [makeImage()],
      }),
    ];
    const ctx = makeCtx({ messages, error: new Error(VISION_ERROR_MESSAGE) });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("continue");
    const nested = nestedBlocks(ctx.messages[0].content[0]);
    expect(nested.some((b) => b.type === "image")).toBe(false);
    expect(nested[0].type).toBe("text");
  });

  test("recovers on provider-wrapped vision rejections the normalized phrase misses", async () => {
    // Anthropic/Gemini wrap the raw upstream prose rather than emitting the
    // normalized "doesn't support image input" phrase; the shared pattern set
    // still classifies these as vision-not-supported.
    for (const message of [
      "Anthropic API error (400): messages.0.content.1.image: This model does not support image input.",
      "Gemini API error (400): vision is not supported for this model.",
    ]) {
      resetVisionRecoveryStoreForTests();
      const ctx = makeCtx({
        messages: [userMessage(makeImage())],
        error: new Error(message),
      });

      await postModelCall(ctx);

      expect(ctx.decision).toBe("continue");
      expect(ctx.messages[0].content[0].type).toBe("text");
    }
  });

  test("captions current-turn tool-result media but leaves stale screenshots for the sanitizer's marker", async () => {
    const messages = [
      userMessage({
        type: "tool_result",
        tool_use_id: "tu-old",
        content: "earlier screenshot",
        contentBlocks: [makeImage()],
      }),
      userMessage({
        type: "tool_result",
        tool_use_id: "tu-new",
        content: "latest screenshot",
        contentBlocks: [makeImage()],
      }),
    ];
    const ctx = makeCtx({ messages, error: new Error(VISION_ERROR_MESSAGE) });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("continue");
    // Stale tool-result media is left raw; the outbound sanitizer strips it to
    // a compact removed-media marker on the retry rather than a full caption.
    const stale = nestedBlocks(ctx.messages[0].content[0]);
    expect(stale[0].type).toBe("image");
    // Current-turn tool-result media is captioned so the retry clears image input.
    const fresh = nestedBlocks(ctx.messages[1].content[0]);
    expect(fresh[0].type).toBe("text");
  });

  test("substitutes a fail-open placeholder when no vision profile exists", async () => {
    fixture.configure({ profiles: [] });
    fixture.configure({ visionProfiles: new Set() });
    const messages = [userMessage(makeImage())];
    const ctx = makeCtx({ messages, error: new Error(VISION_ERROR_MESSAGE) });

    await postModelCall(ctx);

    // The request must still be cleared of image input so the retry can land.
    expect(ctx.decision).toBe("continue");
    const block = ctx.messages[0].content[0];
    expect(block.type).toBe("text");
    expect(block.type === "text" ? block.text : undefined).toContain(
      "no vision-capable model",
    );
  });

  test("recovers only once per turn", async () => {
    const first = makeCtx({
      messages: [userMessage(makeImage())],
      error: new Error(VISION_ERROR_MESSAGE),
    });
    await postModelCall(first);
    expect(first.decision).toBe("continue");

    const second = makeCtx({
      messages: [userMessage(makeImage())],
      error: new Error(VISION_ERROR_MESSAGE),
    });
    await postModelCall(second);

    expect(second.decision).toBe("stop");
    expect(second.messages[0].content[0].type).toBe("image");
  });

  test("stop hook clears the bound so the next turn recovers afresh", async () => {
    await postModelCall(
      makeCtx({
        messages: [userMessage(makeImage())],
        error: new Error(VISION_ERROR_MESSAGE),
      }),
    );
    expect(isVisionRecoveryAttempted("conv-vision")).toBe(true);

    await stop(makeStopCtx());
    expect(isVisionRecoveryAttempted("conv-vision")).toBe(false);

    const next = makeCtx({
      messages: [userMessage(makeImage())],
      error: new Error(VISION_ERROR_MESSAGE),
    });
    await postModelCall(next);
    expect(next.decision).toBe("continue");
  });

  test("does not retry when the rejection matches but history has no images", async () => {
    const ctx = makeCtx({
      messages: [userMessage({ type: "text", text: "just text" })],
      error: new Error(VISION_ERROR_MESSAGE),
    });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("stop");
  });

  test("ignores non-vision rejections", async () => {
    const messages = [userMessage(makeImage())];
    const ctx = makeCtx({
      messages,
      error: new Error("Provider returned error (500): upstream unavailable"),
    });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("stop");
    expect(ctx.messages[0].content[0].type).toBe("image");
    expect(isVisionRecoveryAttempted("conv-vision")).toBe(false);
  });

  test("leaves a finalized reply untouched", async () => {
    const messages = [userMessage(makeImage())];
    const ctx = makeCtx({ messages });

    await postModelCall(ctx);

    expect(ctx.decision).toBe("stop");
    expect(ctx.messages[0].content[0].type).toBe("image");
  });
});
