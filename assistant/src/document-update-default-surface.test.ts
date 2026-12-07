import { describe, expect, test } from "bun:test";

import { resolveDefaultSurface } from "./plugins/defaults/documents/skills/document-editor/scripts/cli.js";

function summary(surfaceId: string, updatedAt: number) {
  return {
    surfaceId,
    title: surfaceId,
    wordCount: 1,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("resolveDefaultSurface — the update flow's default target", () => {
  test("the list route's most recently updated document wins", () => {
    const now = Date.now();
    // The documents list is ordered most-recently-updated first.
    const documents = [
      summary("doc-fresh", now),
      summary("doc-old", now - 10_000),
    ];

    expect(resolveDefaultSurface(documents)).toBe("doc-fresh");
  });

  test("errors helpfully when the conversation has no document", () => {
    expect(() => resolveDefaultSurface([])).toThrow(/no document is open/);
  });
});
