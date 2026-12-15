import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  minimalValidPng,
  pngWithEncoderHole,
  pngWithTruncatedIdat,
} from "../../../__tests__/fixtures/image-structure-fixtures.js";
import { uploadAttachment } from "../../../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
  getMessages,
} from "../../../persistence/conversation-crud.js";
import { getDb, getMemorySqlite } from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { base64Source } from "../../../providers/media-resolve.js";
import type { ContentBlock } from "../../../providers/types.js";
import {
  persistUnsendableImageDowngrades,
  recoverUnsendableImages,
  unsendableImageReplacement,
} from "./recover.js";

await initializeDb();

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  getMemorySqlite()?.run("DELETE FROM memory_segments");
  getMemorySqlite()?.run("DELETE FROM memory_embeddings");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

const CORRUPT_IMAGE_DATA = pngWithEncoderHole().toString("base64");

function corruptImageBlock(): Extract<ContentBlock, { type: "image" }> {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: CORRUPT_IMAGE_DATA,
    },
    _attachmentId: "att-corrupt-1",
  };
}

describe("unsendableImageReplacement — corrupt bytes", () => {
  beforeEach(() => {
    resetTables();
  });

  test("a corrupt inline image becomes a note naming its attachment", async () => {
    const replacement = await unsendableImageReplacement(corruptImageBlock());

    expect(replacement?.type).toBe("text");
    if (replacement?.type !== "text") {
      throw new Error("Expected a text note");
    }
    expect(replacement.text).toContain("corrupt");
    expect(replacement.text).toContain("attachment att-corrupt-1");
  });

  test("a corrupt workspace_ref image becomes a note naming its attachment", async () => {
    const corruptBytes = pngWithTruncatedIdat();
    const stored = await uploadAttachment(
      "qa-shot.png",
      "image/png",
      corruptBytes.toString("base64"),
    );
    const referenceBlock: Extract<ContentBlock, { type: "image" }> = {
      type: "image",
      source: {
        type: "workspace_ref",
        media_type: "image/png",
        attachmentId: stored.id,
        sizeBytes: corruptBytes.length,
        width: 128,
        height: 128,
      },
    };

    const replacement = await unsendableImageReplacement(referenceBlock);

    expect(replacement?.type).toBe("text");
    if (replacement?.type !== "text") {
      throw new Error("Expected a text note");
    }
    expect(replacement.text).toContain("corrupt");
    expect(replacement.text).toContain(`attachment ${stored.id}`);
  });

  test("a structurally sound image is left untouched", async () => {
    const validBlock: Extract<ContentBlock, { type: "image" }> = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: minimalValidPng().toString("base64"),
      },
    };

    expect(await unsendableImageReplacement(validBlock)).toBeNull();
  });
});

describe("recoverUnsendableImages — corrupt tool_result screenshot", () => {
  beforeEach(() => {
    resetTables();
  });

  test("the corrupt nested block is noted out and the pairing stays intact", async () => {
    const messages = [
      {
        role: "assistant" as const,
        content: [
          {
            type: "tool_use" as const,
            id: "toolu_screenshot_1",
            tool_use_id: "toolu_screenshot_1",
            name: "computer_screenshot",
            input: {},
          },
        ],
      },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            tool_use_id: "toolu_screenshot_1",
            content: "Screenshot captured",
            contentBlocks: [corruptImageBlock()],
          },
        ],
      },
    ];

    const { changed, messages: recovered } =
      await recoverUnsendableImages(messages);

    expect(changed).toBe(true);
    const toolResult = recovered[1].content.find(
      (b) => b.type === "tool_result",
    );
    if (toolResult?.type !== "tool_result") {
      throw new Error("Expected the tool_result to survive");
    }
    expect(toolResult.contentBlocks?.[0]).toMatchObject({ type: "text" });
    if (toolResult.contentBlocks?.[0]?.type !== "text") {
      throw new Error("Expected a text note");
    }
    expect(toolResult.contentBlocks[0].text).toContain("corrupt");
  });
});

describe("persistUnsendableImageDowngrades — corrupt stored image", () => {
  beforeEach(() => {
    resetTables();
  });

  test("the stored row is rewritten to the note and the rewrite is idempotent", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ ...corruptImageBlock() }]),
      { skipIndexing: true },
    );

    const rewritten = await persistUnsendableImageDowngrades(conv.id);
    expect(rewritten).toBe(1);

    const [row] = getMessages(conv.id);
    const block = row.content[0];
    if (block.type !== "text") {
      throw new Error("Expected the stored image to be rewritten to a note");
    }
    expect(block.text).toContain("corrupt");
    // The bytes must be gone from the row so they cannot rehydrate and
    // re-reject on later turns.
    expect(JSON.stringify(row.content)).not.toContain(CORRUPT_IMAGE_DATA);

    // Idempotent: the note is no longer an image, so a second pass no-ops.
    expect(await persistUnsendableImageDowngrades(conv.id)).toBe(0);
  });
});

import * as imageOptimize from "../../../agent/image-optimize.js";

const SHRUNK_DATA = "c2hydW5r"; // base64 for "shrunk"

function oversizedPngBase64(): string {
  const width = 12000;
  const height = 9000;
  return Buffer.from(
    Uint8Array.from([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a, // PNG signature
      0x00,
      0x00,
      0x00,
      0x0d, // IHDR length (13)
      0x49,
      0x48,
      0x44,
      0x52, // "IHDR"
      (width >>> 24) & 0xff,
      (width >>> 16) & 0xff,
      (width >>> 8) & 0xff,
      width & 0xff,
      (height >>> 24) & 0xff,
      (height >>> 16) & 0xff,
      (height >>> 8) & 0xff,
      height & 0xff,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00,
    ]),
  ).toString("base64");
}

function toolResultWithImage(data: string): ContentBlock {
  return {
    type: "tool_result",
    tool_use_id: "toolu_123",
    content: "Screenshot captured",
    contentBlocks: [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data },
      },
    ],
  };
}

function storedContent(conversationId: string): ContentBlock[][] {
  return getMessages(conversationId).map((row) => row.content);
}

describe("persistUnsendableImageDowngrades (downscalable host)", () => {
  afterEach(() => {
    mock.restore();
  });
  beforeEach(() => {
    spyOn(imageOptimize, "optimizeImageForTransport").mockResolvedValue({
      data: SHRUNK_DATA,
      mediaType: "image/jpeg",
    });
  });

  beforeEach(() => {
    resetTables();
  });

  /** JARVIS-1041: an oversized screenshot that CAN be shrunk must persist the
   *  downscaled bytes, not the note and not the original. */
  test("persists the downscaled image for a shrinkable tool_result screenshot", async () => {
    // GIVEN a tool_result holding an oversized but shrinkable screenshot
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([toolResultWithImage(oversizedPngBase64())]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN the nested block stays an image, rewritten to the downscaled payload
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    const toolResult = content.find((block) => block.type === "tool_result");
    const nested = toolResult?.contentBlocks?.[0];
    if (nested?.type !== "image") {
      throw new Error("Expected the rewritten tool result to contain an image");
    }
    expect(base64Source(nested.source).data).toBe(SHRUNK_DATA);
  });

  /** The resize replaces the block's whole source, so a reference-backed image
   *  loses `source.attachmentId` along with the reference. The id has to be
   *  derived from either shape and re-stamped, or the durable rewrite untags a
   *  camera frame permanently. */
  test("a resized workspace_ref keeps its attachment id on the rebuilt block", async () => {
    const stored = await uploadAttachment(
      "frame.png",
      "image/png",
      oversizedPngBase64(),
    );
    const referenceBlock: Extract<ContentBlock, { type: "image" }> = {
      type: "image",
      source: {
        type: "workspace_ref",
        media_type: "image/png",
        attachmentId: stored.id,
        sizeBytes: 128,
        // Persisted references carry the dimension hints the provider caps are
        // judged against (see `attachmentsToReferenceBlocks`).
        width: 12000,
        height: 9000,
      },
    };

    const replacement = await unsendableImageReplacement(referenceBlock);

    // The source was flattened to the shrunk inline bytes...
    expect(replacement).toMatchObject({
      type: "image",
      source: { type: "base64", data: SHRUNK_DATA },
    });
    // ...and the link to the attachment row survived the flattening.
    expect(replacement).toHaveProperty("_attachmentId", stored.id);
  });

  /** An inline resize input carries its id on the top-level field instead. */
  test("a resized inline block keeps its top-level attachment id", async () => {
    const inlineBlock: Extract<ContentBlock, { type: "image" }> = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: oversizedPngBase64(),
      },
      _attachmentId: "att-inline-1",
    };

    const replacement = await unsendableImageReplacement(inlineBlock);

    expect(replacement).toMatchObject({
      type: "image",
      source: { type: "base64", data: SHRUNK_DATA },
      _attachmentId: "att-inline-1",
    });
  });

  /** Re-running is a no-op: the downscaled payload is within limits. */
  test("is idempotent after a downscale rewrite", async () => {
    // GIVEN a conversation whose oversized screenshot was already downscaled
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([toolResultWithImage(oversizedPngBase64())]),
      { skipIndexing: true },
    );
    expect(await persistUnsendableImageDowngrades(conv.id)).toBe(1);

    // WHEN the downgrade runs again
    const secondRun = await persistUnsendableImageDowngrades(conv.id);

    // THEN nothing further is rewritten
    expect(secondRun).toBe(0);
  });
});

/**
 * Build a minimal PNG whose IHDR declares the given dimensions. Only the
 * 8-byte signature and the width/height fields (read by `parseImageDimensions`)
 * need to be correct; the rest is padding. The image is not decodable, so
 * `optimizeImageForTransport` leaves it unchanged and produces the unsendable
 * stored-image condition.
 */
function makePngBase64(width: number, height: number, padBytes = 0): string {
  const header = Buffer.from(
    Uint8Array.from([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a, // PNG signature
      0x00,
      0x00,
      0x00,
      0x0d, // IHDR length (13)
      0x49,
      0x48,
      0x44,
      0x52, // "IHDR"
      (width >>> 24) & 0xff,
      (width >>> 16) & 0xff,
      (width >>> 8) & 0xff,
      width & 0xff,
      (height >>> 24) & 0xff,
      (height >>> 16) & 0xff,
      (height >>> 8) & 0xff,
      height & 0xff,
      0x08,
      0x06,
      0x00,
      0x00,
      0x00, // bit depth / color type / etc.
    ]),
  ).toString("base64");
  return padBytes > 0 ? header + "A".repeat(padBytes) : header;
}

type ImageBlock = Extract<ContentBlock, { type: "image" }>;

function imageBlock(data: string, mediaType = "image/png"): ImageBlock {
  return {
    type: "image",
    source: { type: "base64", media_type: mediaType, data },
  };
}

const PROVIDER_MAX_IMAGE_DIMENSION = 8000;

describe("persistUnsendableImageDowngrades", () => {
  beforeEach(() => {
    resetTables();
  });

  /** A stored image past the provider pixel cap is swapped for a text note. */
  test("replaces an oversized image block with a text note", async () => {
    // GIVEN a message holding text plus an image past the pixel cap
    const conv = createConversation();
    const oversized = makePngBase64(PROVIDER_MAX_IMAGE_DIMENSION + 1000, 6000);
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "text", text: "look at this" },
        imageBlock(oversized),
      ]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN one message is rewritten with no image block left
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    expect(content.some((b) => b.type === "image")).toBe(false);
    // AND the original text is preserved alongside the substituted note
    expect(content.filter((b) => b.type === "text")).toHaveLength(2);
  });

  /** The JARVIS-1037 scenario: the rejected original must not resurface next
   *  to a valid re-upload. */
  test("re-uploaded smaller image survives while the rejected original is removed", async () => {
    // GIVEN turn 1 contains an oversized upload that was rejected
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(makePngBase64(12000, 9000))]),
      { skipIndexing: true },
    );
    // AND turn 2 contains a properly sized re-upload
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(minimalValidPng().toString("base64"))]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN only the rejected original is removed
    expect(rewritten).toBe(1);
    const [first, second] = storedContent(conv.id);
    expect(first.some((b) => b.type === "image")).toBe(false);
    // AND the valid re-upload is left intact
    expect(second.some((b) => b.type === "image")).toBe(true);
  });

  /** Sendable images are never disturbed by the recovery path. */
  test("leaves a normally-sized image untouched", async () => {
    // GIVEN a message with an image well within provider limits
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(minimalValidPng().toString("base64"))]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN nothing is rewritten and the image remains
    expect(rewritten).toBe(0);
    const [content] = storedContent(conv.id);
    expect(content.some((b) => b.type === "image")).toBe(true);
  });

  /** The byte-size cap is enforced independently of pixel dimensions. */
  test("removes an image whose payload exceeds the per-image byte cap", async () => {
    // GIVEN an image within the pixel cap but with a payload over 5 MB
    const conv = createConversation();
    const huge = makePngBase64(1000, 1000, 6 * 1024 * 1024);
    await addMessage(conv.id, "user", JSON.stringify([imageBlock(huge)]), {
      skipIndexing: true,
    });

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN the oversized-payload image is removed
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    expect(content.some((b) => b.type === "image")).toBe(false);
  });

  /** The minimum-size floor is enforced alongside the oversized caps: an
   *  image the provider rejects with "Could not process image" (e.g. a
   *  16×14 px upload) must not rehydrate and re-reject on later turns. */
  test("removes an image below the minimum-size floor", async () => {
    // GIVEN a message holding a tiny image below the provider minimum
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(makePngBase64(16, 14))]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN the undersized image is removed (upscale is a no-op on this host)
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    expect(content.some((b) => b.type === "image")).toBe(false);
  });

  /** JARVIS-1041: the oversized image is nested inside a tool_result (e.g. a
   *  browser screenshot), not a top-level block. The downgrade must descend
   *  into tool_result.contentBlocks and swap the nested image for a note, while
   *  keeping the tool_result itself intact so tool_use/tool_result pairing
   *  survives. */
  test("downgrades an oversized image nested in tool_result.contentBlocks", async () => {
    // GIVEN an assistant turn whose tool_result holds an oversized screenshot
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([toolResultWithImage(makePngBase64(12000, 9000))]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN the message is rewritten with the nested image swapped for a note
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    const toolResult = content.find((b) => b.type === "tool_result");
    expect(toolResult).toBeDefined();
    // AND the tool_result is preserved (pairing intact) with no image left
    const nested = toolResult?.contentBlocks;
    expect(nested?.some((b) => b.type === "image")).toBe(false);
    expect(nested?.some((b) => b.type === "text")).toBe(true);
  });

  /** A sendable nested screenshot is never disturbed. */
  test("leaves a normally-sized tool_result image untouched", async () => {
    // GIVEN a tool_result with an image well within provider limits
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        toolResultWithImage(minimalValidPng().toString("base64")),
      ]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN nothing is rewritten and the nested image remains
    expect(rewritten).toBe(0);
    const [content] = storedContent(conv.id);
    const toolResult = content.find((b) => b.type === "tool_result");
    expect(toolResult?.contentBlocks?.some((b) => b.type === "image")).toBe(
      true,
    );
  });

  /** A stored image whose declared media type disagrees with its bytes (e.g.
   *  a JPEG renamed to .png before upload) is relabeled in place — bytes kept,
   *  media_type corrected — so it stops re-rejecting on every later turn. */
  test("relabels a mislabeled image instead of removing it", async () => {
    // GIVEN a normally-sized PNG stored with a declared type of image/jpeg
    const conv = createConversation();
    const pngData = minimalValidPng().toString("base64");
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(pngData, "image/jpeg")]),
      { skipIndexing: true },
    );

    // WHEN the downgrade is persisted
    const rewritten = await persistUnsendableImageDowngrades(conv.id);

    // THEN the image survives with its media type corrected to the sniffed one
    expect(rewritten).toBe(1);
    const [content] = storedContent(conv.id);
    const image = content.find((b) => b.type === "image");
    expect(image).toBeDefined();
    expect(image?.source).toMatchObject({
      type: "base64",
      media_type: "image/png",
      data: pngData,
    });

    // AND a second run is a no-op (the corrected block no longer mismatches)
    expect(await persistUnsendableImageDowngrades(conv.id)).toBe(0);
  });

  /** Re-running after a rewrite is a safe no-op (no image blocks remain). */
  test("is idempotent — a second run rewrites nothing", async () => {
    // GIVEN a conversation whose oversized image has already been downgraded
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([imageBlock(makePngBase64(10000, 10000))]),
      { skipIndexing: true },
    );
    expect(await persistUnsendableImageDowngrades(conv.id)).toBe(1);

    // WHEN the downgrade runs a second time
    const secondRun = await persistUnsendableImageDowngrades(conv.id);

    // THEN nothing further is rewritten
    expect(secondRun).toBe(0);
  });
});

describe("unsendableImageReplacement", () => {
  /** A still-sendable image must be left alone — never replaced with a note.
   *  This is the gate that keeps the in-memory recovery from discarding valid
   *  screenshots when only one image in the turn was actually oversized. */
  test("returns null for an image within the provider caps", async () => {
    const sendable = imageBlock(minimalValidPng().toString("base64"));
    expect(await unsendableImageReplacement(sendable)).toBeNull();
  });

  /** An image past the provider caps that cannot be shrunk on this host (fake
   *  PNG that sips cannot decode) collapses to the unsendable note. */
  test("returns the unsendable note when an oversized image cannot be shrunk", async () => {
    const oversized = imageBlock(makePngBase64(12000, 9000));
    const replacement = await unsendableImageReplacement(oversized);
    expect(replacement?.type).toBe("text");
  });

  /** An image below the provider's minimum-size floor (rejected with "Could
   *  not process image") that cannot be upscaled on this host collapses to
   *  the unsendable note, same as the oversized direction. */
  test("returns the unsendable note when an undersized image cannot be upscaled", async () => {
    const undersized = imageBlock(makePngBase64(16, 14));
    const replacement = await unsendableImageReplacement(undersized);
    expect(replacement?.type).toBe("text");
  });

  /** A within-limits image whose declared media type disagrees with its bytes
   *  is relabeled with the sniffed type instead of being noted out. */
  test("relabels a mislabeled image with its sniffed media type", async () => {
    const pngData = minimalValidPng().toString("base64");
    const mislabeled = imageBlock(pngData, "image/jpeg");
    const replacement = await unsendableImageReplacement(mislabeled);
    expect(replacement).toMatchObject({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: pngData },
    });
  });

  /** Relabeling rebuilds the block, and the rebuilt form is written back to
   *  the stored row. Losing the internal attachment id there would untag a
   *  camera frame for good, so the relabel carries it across. */
  test("relabeling preserves the internal attachment id", async () => {
    const pngData = minimalValidPng().toString("base64");
    const mislabeled = {
      ...imageBlock(pngData, "image/jpeg"),
      _attachmentId: "att-frame-1",
    };
    const replacement = await unsendableImageReplacement(mislabeled);
    expect(replacement).toMatchObject({
      type: "image",
      _attachmentId: "att-frame-1",
    });
  });

  /** Relabeling a persisted (workspace_ref) image keeps the reference shape —
   *  inlining it would bake the full payload into the stored message row. */
  test("relabels a mislabeled workspace_ref without inlining the payload", async () => {
    const pngData = minimalValidPng().toString("base64");
    const stored = await uploadAttachment("photo.png", "image/png", pngData);
    const mislabeledRef: ImageBlock = {
      type: "image",
      source: {
        type: "workspace_ref",
        media_type: "image/jpeg",
        attachmentId: stored.id,
        sizeBytes: Buffer.from(pngData, "base64").length,
      },
    };

    const replacement = await unsendableImageReplacement(mislabeledRef);

    expect(replacement).toMatchObject({
      type: "image",
      source: {
        type: "workspace_ref",
        media_type: "image/png",
        attachmentId: stored.id,
      },
    });
    // AND the corrected reference no longer matches on a second pass
    if (replacement?.type !== "image") {
      throw new Error("Expected an image replacement");
    }
    expect(await unsendableImageReplacement(replacement)).toBeNull();
  });
});
