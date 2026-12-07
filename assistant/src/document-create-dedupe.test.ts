import { describe, expect, test } from "bun:test";

import { pickReusableEmptyDraft } from "./plugins/defaults/documents/skills/document-editor/scripts/cli.js";

const WINDOW_MS = 5 * 60 * 1000;

function summary(params: {
  surfaceId: string;
  title?: string;
  wordCount?: number;
  createdAt?: number;
}) {
  const createdAt = params.createdAt ?? Date.now();
  return {
    surfaceId: params.surfaceId,
    title: params.title ?? "Untitled Document",
    wordCount: params.wordCount ?? 0,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("pickReusableEmptyDraft — the create flow's empty-draft dedupe", () => {
  test("reuses an empty same-title doc when incoming content is non-empty", () => {
    const now = Date.now();
    const documents = [
      summary({
        surfaceId: "doc-empty-seeded",
        title: "My Post",
        createdAt: now,
      }),
    ];

    expect(pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS)).toBe(
      "doc-empty-seeded",
    );
  });

  test("does not dedupe when the seeded doc already has content", () => {
    const now = Date.now();
    const documents = [
      summary({
        surfaceId: "doc-has-content",
        title: "My Post",
        wordCount: 2,
        createdAt: now,
      }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("does not dedupe when the seeded empty doc is outside the 5-minute window", () => {
    const now = Date.now();
    const documents = [
      summary({
        surfaceId: "doc-stale-empty",
        title: "My Post",
        // 10 minutes ago — outside the 5-minute dedupe window.
        createdAt: now - 10 * 60 * 1000,
      }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("the title must match exactly", () => {
    const now = Date.now();
    const documents = [
      summary({ surfaceId: "doc-other", title: "My Post 2", createdAt: now }),
    ];

    expect(
      pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS),
    ).toBeNull();
  });

  test("among several candidates, the most recently created wins", () => {
    const now = Date.now();
    const documents = [
      summary({
        surfaceId: "doc-older",
        title: "My Post",
        createdAt: now - 1000,
      }),
      summary({ surfaceId: "doc-newer", title: "My Post", createdAt: now }),
    ];

    expect(pickReusableEmptyDraft(documents, "My Post", now, WINDOW_MS)).toBe(
      "doc-newer",
    );
  });
});
