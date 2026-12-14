import { beforeEach, describe, expect, test } from "bun:test";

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
