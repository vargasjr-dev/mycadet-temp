import { describe, expect, test } from "bun:test";

import {
  DOCUMENT_EDIT_TOOL_NAMES,
  DOCUMENT_MUTATION_TOOL_NAMES,
  REOPENABLE_DOCUMENT_MUTATION_TOOL_NAMES,
} from "./document-tools.js";

// The web transcript anchors its changed-document chips on the reopenable
// subset and its inline-preview bookkeeping on the edit subset. Pinning all
// three keeps a new entry in `DOCUMENT_MUTATION_TOOLS` from silently landing
// in the wrong subsets.
describe("document mutation tool metadata", () => {
  test("the mutation set is exactly the four write tools", () => {
    expect([...DOCUMENT_MUTATION_TOOL_NAMES]).toEqual([
      "document_create",
      "document_update",
      "document_replace_text",
      "document_delete",
    ]);
  });

  test("the reopenable subset drops document_delete and keeps the rest", () => {
    expect([...REOPENABLE_DOCUMENT_MUTATION_TOOL_NAMES]).toEqual([
      "document_create",
      "document_update",
      "document_replace_text",
    ]);
  });

  test("the edit subset is exactly the two write-into-existing tools", () => {
    expect([...DOCUMENT_EDIT_TOOL_NAMES]).toEqual([
      "document_update",
      "document_replace_text",
    ]);
  });
});
