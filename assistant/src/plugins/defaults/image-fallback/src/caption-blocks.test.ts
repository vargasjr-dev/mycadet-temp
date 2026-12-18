import { describe, expect, test } from "bun:test";

import type { Message } from "@mycadet/plugin-api";

import { flattenTextOnlyBlocks } from "./caption-blocks.js";

describe("flattenTextOnlyBlocks", () => {
  test("leaves a single text block untouched", () => {
    /**
     * Tests that content already in the shape providers serialize as a string
     * is not rebuilt.
     */

    // GIVEN a user message holding one text block
    const block = { type: "text" as const, text: "just text" };
    const messages: Message[] = [{ role: "user", content: [block] }];

    // WHEN the content is flattened
    const flattened = flattenTextOnlyBlocks(messages);

    // THEN nothing changes
    expect(flattened).toBe(0);
    expect(messages[0].content).toEqual([block]);
  });

  test("leaves content holding a non-text block untouched", () => {
    /**
     * Tests that merging never discards a block the provider must serialize on
     * its own, e.g. an attached file.
     */

    // GIVEN a user message mixing text with a file block
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "see the attachment" },
          {
            type: "file",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: "pdfdata",
            },
          },
        ],
      },
    ];

    // WHEN the content is flattened
    const flattened = flattenTextOnlyBlocks(messages);

    // THEN both blocks survive
    expect(flattened).toBe(0);
    expect(messages[0].content).toHaveLength(2);
    expect(messages[0].content[1].type).toBe("file");
  });

  test("leaves assistant content untouched", () => {
    /**
     * Tests that only user content is merged: assistant block boundaries carry
     * provider-side meaning (streamed parts, tool calls).
     */

    // GIVEN an assistant message with two text blocks
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      },
    ];

    // WHEN the content is flattened
    const flattened = flattenTextOnlyBlocks(messages);

    // THEN the blocks stay separate
    expect(flattened).toBe(0);
    expect(messages[0].content).toHaveLength(2);
  });
});
