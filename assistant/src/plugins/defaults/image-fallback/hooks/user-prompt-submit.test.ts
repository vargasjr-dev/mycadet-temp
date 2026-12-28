import assert from "node:assert/strict";
import { describe, expect, mock, test } from "bun:test";

import type { Message } from "@mycadet/plugin-api";

import {
  imageBlock,
  imageMsg,
  makeCtx,
  sendMessageResponse,
  textMsg,
  textOf,
  toolResult,
  useVisionFixture,
} from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const userPromptSubmit = (await import("./user-prompt-submit.js")).default;
const { CAPTION_TIMEOUT_MS } = await import("../src/vision-caption.js");

describe("image-fallback user-prompt-submit hook", () => {
  test("is a no-op when the active model supports vision", async () => {
    fixture.configure({ visionProfiles: new Set(["text-only"]) }); // active profile supports vision
    const messages = [imageMsg()];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("image");
  });

  test("uses the model id fallback when no named profile exists", async () => {
    fixture.configure({ profiles: [] });
    const messages = [imageMsg()];
    const ctx = makeCtx({
      latestMessages: messages,
      modelProfileKey: "text-only-model",
    });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
  });

  test("leaves images alone when the profileless model id supports vision", async () => {
    fixture.configure({ profiles: [] });
    const messages = [imageMsg()];
    const ctx = makeCtx({
      latestMessages: messages,
      modelProfileKey: "claude-sonnet-4-6",
    });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("image");
  });

  test("does not gate on isNonInteractive — captions even for background runs", async () => {
    const messages = [imageMsg()];
    const ctx = makeCtx({ latestMessages: messages, isNonInteractive: true });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "[Image auto-described",
    );
  });

  test("replaces image blocks with captions when active model is text-only", async () => {
    const messages = [imageMsg("img1")];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(textOf(ctx.latestMessages[0].content[0])).toBe(
      "[Image auto-described for text-only model: A red chart showing Q3 revenue.]",
    );
  });

  test("caption states the model can't view images and the text is derived", async () => {
    const messages = [imageMsg("img1")];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    const text = textOf(ctx.latestMessages[0].content[0]);
    expect(text).toContain("text-only model");
    expect(text).toContain("auto-described");
  });

  test("does not embed the saved image path in the caption text", async () => {
    const messages = [imageMsg("img1")];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    const text = textOf(ctx.latestMessages[0].content[0]);
    expect(text).not.toContain("saved to");
    expect(text).not.toContain("/workspace/data/attachments/");
  });

  test("preserves the user's own text around the caption it substitutes", async () => {
    /**
     * Tests that surrounding prose survives the substitution, merged with the
     * caption in submitted order.
     */

    // GIVEN a submitted message that wraps an image in the user's own prose
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this:" },
          imageBlock("img1"),
          { type: "text", text: "What do you see?" },
        ],
      },
    ];
    const ctx = makeCtx({ latestMessages: messages });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the caption replaces the image between the two prose blocks, and
    // the now text-only content is merged into the single block providers
    // serialize as a plain string
    expect(ctx.latestMessages[0].content).toHaveLength(1);
    expect(textOf(ctx.latestMessages[0].content[0])).toBe(
      "Look at this:\n\n[Image auto-described for text-only model: A red chart showing Q3 revenue.]\n\nWhat do you see?",
    );
  });

  test("uses fail-open placeholder when no vision profile is configured", async () => {
    fixture.configure({ visionProfiles: new Set<string>() }); // no vision profiles
    const messages = [imageMsg()];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "no vision-capable model",
    );
  });

  test("uses fail-open placeholder when provider resolution returns null", async () => {
    fixture.configure({ provider: null });
    const messages = [imageMsg()];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "auto-description failed",
    );
  });

  test("the vision request time-box finishes inside the hook time-box", () => {
    // Plugin hooks are time-boxed at 30s (HOOK_TIMEOUT_MS). The vision
    // request must settle sooner so a timeout can still substitute prompt text.
    expect(CAPTION_TIMEOUT_MS).toBe(25_000);
    expect(CAPTION_TIMEOUT_MS).toBeLessThan(30_000);
  });

  test("substitutes timeout prompt text when the vision request times out", async () => {
    /**
     * Tests that a vision-caption timeout keeps the turn alive: the image
     * becomes prompt text naming the model that timed out, instead of
     * remaining a raw image a text-only provider would reject.
     */

    // GIVEN a vision caption request that times out
    const timeoutProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        throw new DOMException("The operation timed out", "TimeoutError");
      },
    };
    fixture.configure({ provider: timeoutProvider });

    // AND a turn that submits an image to a text-only model
    const messages = [imageMsg()];
    const ctx = makeCtx({ latestMessages: messages });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the image is replaced with timeout prompt text naming the vision model
    const text = textOf(ctx.latestMessages[0].content[0]);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(text).toBe(
      '[Image: the vision model "Vision" timed out reading it. Consider using a different vision-capable model.]',
    );
  });

  test("treats an aborted vision request as a timeout", async () => {
    const abortProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        throw new DOMException("This operation was aborted", "AbortError");
      },
    };
    fixture.configure({ provider: abortProvider });

    const ctx = makeCtx({ latestMessages: [imageMsg()] });
    await userPromptSubmit(ctx);
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "timed out reading it",
    );
  });

  test("uses fail-open placeholder when the vision request fails for a non-timeout reason", async () => {
    const failingProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        throw new Error("upstream 500");
      },
    };
    fixture.configure({ provider: failingProvider });

    const ctx = makeCtx({ latestMessages: [imageMsg()] });
    await userPromptSubmit(ctx);
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "auto-description failed",
    );
    expect(textOf(ctx.latestMessages[0].content[0])).not.toContain("timed out");
  });

  test("does not cache a timed-out caption; a later turn retries the vision call", async () => {
    let callCount = 0;
    const timeoutThenOk = {
      name: "mock-vision-provider",
      async sendMessage() {
        callCount++;
        if (callCount === 1) {
          throw new DOMException("The operation timed out", "TimeoutError");
        }
        return sendMessageResponse;
      },
    };
    fixture.configure({ provider: timeoutThenOk });

    const ctx1 = makeCtx({ latestMessages: [imageMsg("timeout-then-ok")] });
    await userPromptSubmit(ctx1);
    expect(textOf(ctx1.latestMessages[0].content[0])).toContain(
      "timed out reading it",
    );
    expect(callCount).toBe(1);

    const ctx2 = makeCtx({ latestMessages: [imageMsg("timeout-then-ok")] });
    await userPromptSubmit(ctx2);
    expect(callCount).toBe(2);
    expect(textOf(ctx2.latestMessages[0].content[0])).toContain(
      "[Image auto-described",
    );
  });

  test("passes an abort signal so the vision request is time-boxed", async () => {
    let seenSignal: AbortSignal | undefined;
    const trackingProvider = {
      name: "mock-vision-provider",
      async sendMessage(
        _messages: unknown,
        options?: { signal?: AbortSignal },
      ) {
        seenSignal = options?.signal;
        return sendMessageResponse;
      },
    };
    fixture.configure({ provider: trackingProvider });

    await userPromptSubmit(makeCtx({ latestMessages: [imageMsg()] }));
    expect(seenSignal).toBeDefined();
    expect(seenSignal!.aborted).toBe(false);
  });

  test("settles a hung vision request at the caption time-box instead of failing the hook", async () => {
    /**
     * Tests that the timeout is on the vision request itself: a provider that
     * never resolves is still settled, and the hook substitutes timeout
     * prompt text instead of discarding the substitution.
     */

    // GIVEN a vision request that hangs and ignores abort
    const hungProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        return new Promise(() => {});
      },
    };
    fixture.configure({ provider: hungProvider });

    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = mock((ms: number) => {
      expect(ms).toBe(CAPTION_TIMEOUT_MS);
      return originalTimeout(5);
    });
    const abortSignal = AbortSignal;
    abortSignal.timeout = timeoutSpy;

    try {
      const ctx = makeCtx({ latestMessages: [imageMsg("hung")] });
      await userPromptSubmit(ctx);
      expect(textOf(ctx.latestMessages[0].content[0])).toContain(
        "timed out reading it",
      );
      expect(timeoutSpy).toHaveBeenCalled();
    } finally {
      abortSignal.timeout = originalTimeout;
    }
  });

  test("caches captions — second call with same image does not invoke provider", async () => {
    let callCount = 0;
    const trackingProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        callCount++;
        return sendMessageResponse;
      },
    };
    // Override the mock to track calls.
    fixture.configure({ provider: trackingProvider });

    const messages1 = [imageMsg("same-data")];
    const ctx1 = makeCtx({ latestMessages: messages1 });
    await userPromptSubmit(ctx1);
    expect(callCount).toBe(1);

    // Second turn with the same image — should hit cache, no new provider call.
    const messages2 = [imageMsg("same-data")];
    const ctx2 = makeCtx({ latestMessages: messages2 });
    await userPromptSubmit(ctx2);
    expect(callCount).toBe(1); // still 1 — cache hit
  });

  test("captions images nested in a historical tool_result's contentBlocks", async () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [toolResult([imageBlock("nested-shot")])],
      },
    ];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    const result = ctx.latestMessages[0].content[0];
    assert(result?.type === "tool_result", "Expected a tool result block");
    expect(result.type).toBe("tool_result");
    expect(result.contentBlocks![0].type).toBe("text");
    expect(textOf(result.contentBlocks![0])).toContain("[Image auto-described");
  });

  test("handles multiple images across multiple messages", async () => {
    const messages: Message[] = [
      imageMsg("img-a"),
      textMsg("and another:"),
      {
        role: "user",
        content: [imageBlock("img-b"), { type: "text", text: "both?" }],
      },
    ];
    const ctx = makeCtx({ latestMessages: messages });
    await userPromptSubmit(ctx);
    expect(ctx.latestMessages[0].content[0].type).toBe("text");
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "[Image auto-described",
    );
    expect(ctx.latestMessages[2].content).toHaveLength(1);
    expect(textOf(ctx.latestMessages[2].content[0])).toContain(
      "[Image auto-described",
    );
    expect(textOf(ctx.latestMessages[2].content[0])).toEndWith("\n\nboth?");
  });
});

describe("image-fallback dropped-image notice", () => {
  test("posts a transcript card when this turn's image cannot be described", async () => {
    /**
     * Tests that an image the model never receives in any form is reported to
     * the user instead of being dropped silently.
     */

    // GIVEN a workspace with no vision-capable profile to caption with
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a turn that submits prose plus an image
    const submitted: Message = {
      role: "user",
      content: [{ type: "text", text: "look at this" }, imageBlock("dropped")],
    };
    const ctx = makeCtx({ latestMessages: [submitted] });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the model receives the prose and a placeholder, merged into the
    // single text block providers serialize as a plain string
    expect(ctx.latestMessages[0].content).toHaveLength(1);
    expect(textOf(ctx.latestMessages[0].content[0])).toBe(
      "look at this\n\n[Image: no vision-capable model configured to describe it]",
    );

    // AND the transcript carries one card telling the user the image was not sent
    expect(fixture.persistedCards).toHaveLength(1);
    expect(fixture.persistedCards[0].conversationId).toBe("c1");
    expect(fixture.persistedCards[0].text).toBe(
      "The image you attached was not sent to the model: no vision-capable model is configured to describe it. Configure one to use images in this conversation.",
    );
    expect(fixture.persistedCards[0].metadata).toMatchObject({
      plugin: "image-fallback",
      droppedImageCount: 1,
    });
  });

  test("reports every image the turn attached in a single card", async () => {
    /**
     * Tests that one turn attaching several undescribable images produces one
     * card that counts them.
     */

    // GIVEN no vision-capable profile
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a turn that submits two images
    const submitted: Message = {
      role: "user",
      content: [imageBlock("drop-a"), imageBlock("drop-b")],
    };
    const ctx = makeCtx({ latestMessages: [submitted] });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN a single card reports both
    expect(fixture.persistedCards).toHaveLength(1);
    expect(fixture.persistedCards[0].text).toContain(
      "The 2 images you attached",
    );
    expect(fixture.persistedCards[0].metadata.droppedImageCount).toBe(2);
  });

  test("posts a card when an injector rebuilt the submitted message", async () => {
    /**
     * Tests that the notice survives an earlier hook replacing the tail
     * message object, which memory and runtime-context injection do when they
     * append their blocks to the submitted message.
     */

    // GIVEN no vision-capable profile
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a submitted message carrying an image
    const submitted: Message = {
      role: "user",
      content: [imageBlock("dropped")],
    };

    // AND a working history whose tail is a rebuilt copy of it, carrying an
    // injected context block, rather than the submitted object itself
    const injected: Message = {
      role: "user",
      content: [
        ...submitted.content,
        { type: "text", text: "<runtime_context />" },
      ],
    };
    const ctx = makeCtx({
      latestMessages: [injected],
      originalMessages: Object.freeze([submitted]),
    });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the user is still told the image was not sent
    expect(fixture.persistedCards).toHaveLength(1);
    expect(fixture.persistedCards[0].metadata.droppedImageCount).toBe(1);
  });

  test("posts no card when a vision profile describes the image", async () => {
    /**
     * Tests that a captioned image is not reported as dropped: the model does
     * receive its content.
     */

    // GIVEN a vision-capable profile and a submitted image
    const ctx = makeCtx({ latestMessages: [imageMsg("described")] });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the image is captioned and nothing is reported to the user
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "[Image auto-described",
    );
    expect(fixture.persistedCards).toHaveLength(0);
  });

  test("posts no card for raw images the sweep re-encounters from earlier turns", async () => {
    /**
     * Tests that the notice fires once. Persisted rows keep their raw images,
     * so every later turn's sweep drops them again.
     */

    // GIVEN no vision-capable profile
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a history whose earlier turn holds a raw image, with this turn
    // submitting text only
    const history = [imageMsg("from-an-earlier-turn"), textMsg("follow up")];
    const ctx = makeCtx({ latestMessages: history });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the older image is still replaced for the provider call
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "no vision-capable model",
    );

    // AND no card repeats a notice the user already saw
    expect(fixture.persistedCards).toHaveLength(0);
  });

  test("posts no card for media a tool returned", async () => {
    /**
     * Tests that tool-returned media stays out of the user-facing tally: the
     * user did not attach it.
     */

    // GIVEN no vision-capable profile
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a submitted message carrying a tool result with a screenshot
    const ctx = makeCtx({
      latestMessages: [
        { role: "user", content: [toolResult([imageBlock("screenshot")])] },
      ],
    });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the nested image is replaced without notifying the user
    const result = ctx.latestMessages[0].content[0];
    assert(result?.type === "tool_result", "Expected a tool result block");
    expect(textOf(result.contentBlocks![0])).toContain(
      "no vision-capable model",
    );
    expect(fixture.persistedCards).toHaveLength(0);
  });

  test("still runs the turn when the notice cannot be persisted", async () => {
    /**
     * Tests that the notice is best-effort: losing it must not fail the turn.
     */

    // GIVEN no vision-capable profile
    fixture.configure({ visionProfiles: new Set<string>() });

    // AND a transcript that rejects the card write
    fixture.removeConversation();
    const ctx = makeCtx({ latestMessages: [imageMsg("dropped")] });

    // WHEN the turn starts
    await userPromptSubmit(ctx);

    // THEN the substitution still reaches the provider-bound history
    expect(textOf(ctx.latestMessages[0].content[0])).toContain(
      "no vision-capable model",
    );
  });
});
