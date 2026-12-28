import { describe, expect, test } from "bun:test";

import type { ConversationDeletedContext } from "@mycadet/plugin-api";

import {
  imageMsg,
  logger,
  makeCtx,
  sendMessageResponse,
  useVisionFixture,
} from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const userPromptSubmit = (await import("./user-prompt-submit.js")).default;
const conversationDeleted = (await import("./conversation-deleted.js")).default;

describe("image-fallback conversation-deleted hook", () => {
  function makeDeletedCtx(conversationId: string): ConversationDeletedContext {
    return {
      conversationId,
      logger,
      broadcast: () => {},
    };
  }

  test("a deleted conversation's captions no longer serve cache hits", async () => {
    let callCount = 0;
    const trackingProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        callCount++;
        return sendMessageResponse;
      },
    };
    fixture.configure({ provider: trackingProvider });

    // Caption an image in the doomed conversation.
    const ctx1 = makeCtx({
      conversationId: "conv-doomed",
      latestMessages: [imageMsg("doomed-image")],
    });
    await userPromptSubmit(ctx1);
    expect(callCount).toBe(1);

    await conversationDeleted(makeDeletedCtx("conv-doomed"));

    // The same image in another conversation must re-caption: the derived
    // text did not outlive the conversation that produced it.
    const ctx2 = makeCtx({
      conversationId: "conv-other",
      latestMessages: [imageMsg("doomed-image")],
    });
    await userPromptSubmit(ctx2);
    expect(callCount).toBe(2);
  });

  test("captions shared with a surviving conversation keep serving hits", async () => {
    let callCount = 0;
    const trackingProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        callCount++;
        return sendMessageResponse;
      },
    };
    fixture.configure({ provider: trackingProvider });

    // The same image is captioned in one conversation and cache-hit in a
    // second, which records the second conversation's association.
    const ctxA = makeCtx({
      conversationId: "conv-a",
      latestMessages: [imageMsg("shared-image")],
    });
    await userPromptSubmit(ctxA);
    const ctxB = makeCtx({
      conversationId: "conv-b",
      latestMessages: [imageMsg("shared-image")],
    });
    await userPromptSubmit(ctxB);
    expect(callCount).toBe(1);

    await conversationDeleted(makeDeletedCtx("conv-a"));

    // conv-b still references the image, so its caption survives.
    const ctxB2 = makeCtx({
      conversationId: "conv-b",
      latestMessages: [imageMsg("shared-image")],
    });
    await userPromptSubmit(ctxB2);
    expect(callCount).toBe(1);
  });
});
