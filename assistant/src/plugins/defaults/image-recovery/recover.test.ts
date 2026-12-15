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
