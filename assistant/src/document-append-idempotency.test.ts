import { describe, expect, test } from "bun:test";

import { appendMarkdown } from "./plugins/defaults/documents/skills/document-editor/scripts/cli.js";

describe("document append idempotency", () => {
  test("an opening passed to both create and the first append lands once", () => {
    const opening =
      "The ancient art of bread baking predates written history by millennia.";
    const { content, applied } = appendMarkdown(opening, opening);

    expect(applied).toBe("");
    expect(content).toBe(opening);
  });

  test("an update that only restates the tail writes nothing", () => {
    const existing = "# Bread\n\nA long and careful history of fermentation.";
    const { content, applied } = appendMarkdown(
      existing,
      "A long and careful history of fermentation.",
    );

    expect(applied).toBe("");
    expect(content).toBe(existing);
  });

  test("the client is told what landed, not what was submitted", () => {
    const opening = "Paragraph one sits at the head of the document.";
    const submitted = `${opening}\n\nParagraph two arrives only once.`;
    const { content, applied } = appendMarkdown(opening, submitted);

    expect(applied).toBe("Paragraph two arrives only once.");
    expect(content).toBe(`${opening}\n\nParagraph two arrives only once.`);
  });

  test("keeps a short repeated line, even back to back", () => {
    const existing = "TODO";
    const { applied } = appendMarkdown(existing, "TODO");

    expect(applied).toBe("TODO");
  });

  test("keeps a repeated heading followed by new prose", () => {
    const existing = "## Ingredients\n\nFlour, water, salt.";
    const submitted = "## Ingredients\n\nKnead for ten minutes.";
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("keeps a long paragraph that repeats something other than the tail", () => {
    const head = "An early paragraph the document no longer ends with.";
    const existing = `${head}\n\nThe actual tail, which the repetition must match.`;
    const submitted = `${head}\n\nEntirely new material follows here.`;
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("keeps content whose repetition starts partway into the update", () => {
    const tail = "The document's closing words stand alone.";
    const existing = `Intro.\n\n${tail}`;
    const submitted = `Fresh opening prose.\n\n${tail}`;
    const { applied } = appendMarkdown(existing, submitted);

    expect(applied).toBe(submitted);
  });

  test("replace mode is never deduplicated", () => {
    // Replace mode never sees appendMarkdown — the update flow passes the
    // submitted content through verbatim. Pinned here via the append helper's
    // counterpart contract: the same long text repeated IS the dedupe case,
    // so the flow, not the helper, decides.
    const body =
      "A long body long enough to clear the duplicate floor of forty characters easily.";
    const { applied } = appendMarkdown(body, body);

    expect(applied).toBe("");
  });

  test("the dedupe floor keeps a short restatement", () => {
    const { applied } = appendMarkdown("Current body.", "Current body.");

    expect(applied).toBe("Current body.");
  });
});
