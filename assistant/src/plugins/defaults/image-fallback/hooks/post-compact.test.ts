import assert from "node:assert/strict";
import { describe, expect, test } from "bun:test";

import type { Message } from "@mycadet/plugin-api";

import {
  imageBlock,
  imageMsg,
  makeCompactCtx,
  makeCtx,
  sendMessageResponse,
  textMsg,
  textOf,
  toolResult,
  useVisionFixture,
} from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const userPromptSubmit = (await import("./user-prompt-submit.js")).default;
const postCompact = (await import("./post-compact.js")).default;

describe("image-fallback post-compact hook", () => {
  test("is a no-op when the compacted turn's model supports vision", async () => {
    fixture.configure({ visionProfiles: new Set(["text-only"]) }); // active profile supports vision
    const history = [imageMsg("retained")];
    const ctx = makeCompactCtx({ history });
    await postCompact(ctx);
    expect(ctx.history[0].content[0].type).toBe("image");
  });

  test("captions retained top-level image blocks for a text-only model", async () => {
    const history: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Images retained from the compacted portion of the conversation:",
          },
          imageBlock("retained-shot"),
        ],
      },
    ];
    const ctx = makeCompactCtx({ history });
    await postCompact(ctx);
    expect(ctx.history[0].content).toHaveLength(1);
    expect(textOf(ctx.history[0].content[0])).toBe(
      "Images retained from the compacted portion of the conversation:\n\n[Image auto-described for text-only model: A red chart showing Q3 revenue.]",
    );
  });

  test("captions images nested in restored tool_result contentBlocks", async () => {
    const history: Message[] = [
      textMsg("earlier turn"),
      {
        role: "user",
        content: [toolResult([imageBlock("tail-shot")])],
      },
    ];
    const ctx = makeCompactCtx({ history });
    await postCompact(ctx);
    const result = ctx.history[1].content[0];
    assert(result?.type === "tool_result", "Expected a tool result block");
    expect(result.contentBlocks![0].type).toBe("text");
    expect(textOf(result.contentBlocks![0])).toContain("[Image auto-described");
  });

  test("reuses captions generated earlier in the conversation — no new vision call", async () => {
    let callCount = 0;
    const trackingProvider = {
      name: "mock-vision-provider",
      async sendMessage() {
        callCount++;
        return sendMessageResponse;
      },
    };
    fixture.configure({ provider: trackingProvider });

    // The image is captioned once at ingestion (turn-start sweep)...
    const ctx1 = makeCtx({ latestMessages: [imageMsg("compacted-image")] });
    await userPromptSubmit(ctx1);
    expect(callCount).toBe(1);

    // ...then compaction re-attaches the same raw image from persistence; the
    // post-compact sweep must resolve it from the cache without a vision call.
    const ctx2 = makeCompactCtx({ history: [imageMsg("compacted-image")] });
    await postCompact(ctx2);
    expect(callCount).toBe(1); // still 1 — cache hit
    expect(ctx2.history[0].content[0].type).toBe("text");
  });

  test("uses fail-open placeholder when no vision profile is configured", async () => {
    fixture.configure({ visionProfiles: new Set<string>() }); // no vision profiles
    const ctx = makeCompactCtx({ history: [imageMsg("retained")] });
    await postCompact(ctx);
    expect(ctx.history[0].content[0].type).toBe("text");
    expect(textOf(ctx.history[0].content[0])).toContain(
      "no vision-capable model",
    );
  });
});
