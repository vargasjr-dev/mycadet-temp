import { describe, expect, test } from "bun:test";

import {
  imageBlock,
  makeToolCtx,
  profile,
  textOf,
  toolResult,
  useVisionFixture,
} from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const postToolUse = (await import("./post-tool-use.js")).default;

describe("image-fallback post-tool-use hook", () => {
  test("captions image blocks nested in a tool result for a text-only model", async () => {
    const ctx = makeToolCtx({
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    const block = ctx.toolResponse.contentBlocks![0];
    expect(block.type).toBe("text");
    expect(textOf(block)).toBe(
      "[Image auto-described for text-only model: A red chart showing Q3 revenue.]",
    );
  });

  test("is a no-op when the model that ran supports vision", async () => {
    fixture.visionModels = new Set(["vision-model"]);
    const ctx = makeToolCtx({
      model: "vision-model",
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    expect(ctx.toolResponse.contentBlocks![0].type).toBe("image");
  });

  test("is a no-op when the tool result has no contentBlocks", async () => {
    const ctx = makeToolCtx({ toolResponse: toolResult() });
    await postToolUse(ctx);
    expect(ctx.toolResponse.contentBlocks).toBeUndefined();
  });

  test("preserves non-image contentBlocks and captions only images", async () => {
    const ctx = makeToolCtx({
      toolResponse: toolResult([
        { type: "text", text: "page title" },
        imageBlock("shot1"),
      ]),
    });
    await postToolUse(ctx);
    const blocks = ctx.toolResponse.contentBlocks!;
    expect(textOf(blocks[0])).toBe("page title");
    expect(blocks[1].type).toBe("text");
    expect(textOf(blocks[1])).toContain("[Image auto-described");
  });

  test("uses fail-open placeholder when no vision profile is configured", async () => {
    fixture.visionProfiles = new Set<string>(); // no vision profiles
    const ctx = makeToolCtx({
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    const block = ctx.toolResponse.contentBlocks![0];
    expect(block.type).toBe("text");
    expect(textOf(block)).toContain("no vision-capable model");
  });

  test("substitutes timeout prompt text when the vision request times out", async () => {
    const timeoutProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        throw new DOMException("The operation timed out", "TimeoutError");
      },
    };
    fixture.provider = timeoutProvider;
    const ctx = makeToolCtx({
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    expect(textOf(ctx.toolResponse.contentBlocks![0])).toBe(
      '[Image: the vision model "Vision" timed out reading it. Consider using a different vision-capable model.]',
    );
  });

  test("does not embed the saved image path in the caption text", async () => {
    const ctx = makeToolCtx({
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    const text = textOf(ctx.toolResponse.contentBlocks![0]);
    expect(text).not.toContain("saved to");
  });

  test("is a no-op when contentBlocks carry no image", async () => {
    const textBlock = { type: "text" as const, text: "just text" };
    const ctx = makeToolCtx({ toolResponse: toolResult([textBlock]) });
    await postToolUse(ctx);
    expect(ctx.toolResponse.contentBlocks![0]).toEqual(textBlock);
  });

  test("gates on ctx.model, not the workspace active profile", async () => {
    // The active profile is vision-capable, but the model that actually ran
    // (ctx.model) is text-only — the model that ran must win, so the image is
    // captioned.
    fixture.profiles = [
      profile("vision-active", { isActive: true }),
      profile("vision-profile", {}),
    ];
    fixture.visionProfiles = new Set(["vision-active", "vision-profile"]);
    fixture.visionModels = new Set<string>(); // "text-only-model" is text-only
    const ctx = makeToolCtx({
      model: "text-only-model",
      toolResponse: toolResult([imageBlock("shot1")]),
    });
    await postToolUse(ctx);
    expect(ctx.toolResponse.contentBlocks![0].type).toBe("text");
  });
});
