import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import { inferMimeType } from "@mycadet/service-contracts/attachment-naming";
import { resolveAttachmentFilename } from "@mycadet/service-contracts/attachment-naming";

import {
  type AssistantAttachmentDraft,
  classifyKind,
  cleanAssistantContent,
  contentBlocksToDrafts,
  deduplicateDrafts,
  drainDirectiveDisplayBuffer,
  estimateBase64Bytes,
  extractCadetLinks,
  incompleteCadetLinkSuffixLength,
  MAX_ASSISTANT_ATTACHMENT_BYTES,
  stripCadetLinks,
  validateDrafts,
} from "./assistant-attachments.js";
import {
  DirectiveRequest,
  parseDirectives,
  resolveHostDirective,
  resolveSandboxDirective,
} from "./assistant-attachments.js";

function requireText(block: unknown): string {
  if (
    !block ||
    typeof block !== "object" ||
    !("type" in block) ||
    block.type !== "text" ||
    !("text" in block) ||
    typeof block.text !== "string"
  ) {
    throw new Error("Expected a text content block");
  }
  return block.text;
}

// ---------------------------------------------------------------------------
// estimateBase64Bytes
// ---------------------------------------------------------------------------

describe("estimateBase64Bytes", () => {
  test("returns 0 for empty string", () => {
    expect(estimateBase64Bytes("")).toBe(0);
  });

  test("handles no-padding base64", () => {
    // "abc" → base64 "YWJj" (4 chars, 0 padding → 3 bytes)
    expect(estimateBase64Bytes("YWJj")).toBe(3);
  });

  test("handles single-pad base64", () => {
    // "ab" → base64 "YWI=" (4 chars, 1 padding → 2 bytes)
    expect(estimateBase64Bytes("YWI=")).toBe(2);
  });

  test("handles double-pad base64", () => {
    // "a" → base64 "YQ==" (4 chars, 2 padding → 1 byte)
    expect(estimateBase64Bytes("YQ==")).toBe(1);
  });

  test("estimates correctly for longer strings", () => {
    // 12 base64 chars, no padding → 9 bytes
    expect(estimateBase64Bytes("SGVsbG8gV29y")).toBe(9);
  });

  test("trims trailing whitespace and newlines before estimating", () => {
    // "a" → base64 "YQ==" → 1 byte; trailing newline should not affect result
    expect(estimateBase64Bytes("YQ==\n")).toBe(1);
    expect(estimateBase64Bytes("YQ==\r\n")).toBe(1);
    expect(estimateBase64Bytes("  YQ==  ")).toBe(1);
  });

  test("handles embedded line breaks in base64 (e.g. PEM-style)", () => {
    // "YWJj" split across lines should still yield 3 bytes
    expect(estimateBase64Bytes("YW\nJj")).toBe(3);
  });

  test("reads sizeBytes from a workspace_ref source", () => {
    expect(estimateBase64Bytes({ sizeBytes: 4096 })).toBe(4096);
  });

  test("estimates from inline data on a base64 source", () => {
    expect(estimateBase64Bytes({ data: "YWJj" })).toBe(3);
  });

  test("returns 0 for a source with neither sizeBytes nor data", () => {
    expect(estimateBase64Bytes({})).toBe(0);
  });

  test("returns 0 for a null or undefined source", () => {
    expect(estimateBase64Bytes(null)).toBe(0);
    expect(estimateBase64Bytes(undefined)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// inferMimeType
// ---------------------------------------------------------------------------

describe("inferMimeType", () => {
  test("infers image types", () => {
    expect(inferMimeType("photo.png")).toBe("image/png");
    expect(inferMimeType("photo.jpg")).toBe("image/jpeg");
    expect(inferMimeType("photo.jpeg")).toBe("image/jpeg");
    expect(inferMimeType("sticker.webp")).toBe("image/webp");
    expect(inferMimeType("icon.gif")).toBe("image/gif");
    expect(inferMimeType("diagram.svg")).toBe("image/svg+xml");
  });

  test("infers document types", () => {
    expect(inferMimeType("report.pdf")).toBe("application/pdf");
    expect(inferMimeType("data.json")).toBe("application/json");
    expect(inferMimeType("notes.txt")).toBe("text/plain");
    expect(inferMimeType("readme.md")).toBe("text/markdown");
    expect(inferMimeType("table.csv")).toBe("text/csv");
  });

  test("is case-insensitive on extension", () => {
    expect(inferMimeType("PHOTO.PNG")).toBe("image/png");
    expect(inferMimeType("Report.PDF")).toBe("application/pdf");
  });

  test("returns octet-stream for unknown extension", () => {
    expect(inferMimeType("file.xyz")).toBe("application/octet-stream");
  });

  test("returns octet-stream for no extension", () => {
    expect(inferMimeType("Makefile")).toBe("application/octet-stream");
  });

  test("uses last extension for double-dotted names", () => {
    expect(inferMimeType("archive.tar.gz")).toBe("application/gzip");
  });
});

// ---------------------------------------------------------------------------
// resolveAttachmentFilename
// ---------------------------------------------------------------------------

describe("resolveAttachmentFilename", () => {
  test("honors a label with a recognized extension", () => {
    expect(
      resolveAttachmentFilename(
        "report.pdf",
        "/workspace/out/final-v2.pdf",
        "label",
      ),
    ).toBe("report.pdf");
  });

  test("keeps an extensionless label and appends the path extension", () => {
    expect(
      resolveAttachmentFilename(
        "desktop",
        "/workspace/qa-delete-desktop-dialog.png",
        "label",
      ),
    ).toBe("desktop.png");
  });

  test("appends the path extension to a label with an unrecognized one", () => {
    expect(
      resolveAttachmentFilename("notes.xyz", "/workspace/notes.txt", "label"),
    ).toBe("notes.xyz.txt");
  });

  test("bare labels to distinct files sharing a basename stay unique", () => {
    const first = resolveAttachmentFilename(
      "first",
      "/workspace/a/result.png",
      "label",
    );
    const second = resolveAttachmentFilename(
      "second",
      "/workspace/b/result.png",
      "label",
    );
    expect(first).toBe("first.png");
    expect(second).toBe("second.png");
    expect(first).not.toBe(second);
  });

  test("falls back to path basename when preferred is undefined", () => {
    expect(
      resolveAttachmentFilename(undefined, "/workspace/shot.png", "label"),
    ).toBe("shot.png");
  });

  test("keeps basename fallback even when the path is extensionless too", () => {
    expect(
      resolveAttachmentFilename("build file", "/workspace/Makefile", "label"),
    ).toBe("Makefile");
  });

  test("explicit directive filenames are used verbatim regardless of extension", () => {
    expect(
      resolveAttachmentFilename(
        "custom.dat",
        "/workspace/data.bin",
        "explicit",
      ),
    ).toBe("custom.dat");
    expect(
      resolveAttachmentFilename("no-extension", "/workspace/data.bin"),
    ).toBe("no-extension");
  });
});

// ---------------------------------------------------------------------------
// classifyKind
// ---------------------------------------------------------------------------

describe("classifyKind", () => {
  test("classifies image mime types as image", () => {
    expect(classifyKind("image/png")).toBe("image");
    expect(classifyKind("image/jpeg")).toBe("image");
    expect(classifyKind("image/webp")).toBe("image");
  });

  test("classifies video mime types as video", () => {
    expect(classifyKind("video/mp4")).toBe("video");
    expect(classifyKind("video/webm")).toBe("video");
    expect(classifyKind("video/quicktime")).toBe("video");
  });

  test("classifies non-image non-video mime types as document", () => {
    expect(classifyKind("application/pdf")).toBe("document");
    expect(classifyKind("text/plain")).toBe("document");
    expect(classifyKind("application/octet-stream")).toBe("document");
  });
});

// ---------------------------------------------------------------------------
// validateDrafts
// ---------------------------------------------------------------------------

function makeDraft(
  overrides: Partial<AssistantAttachmentDraft> = {},
): AssistantAttachmentDraft {
  return {
    sourceType: "sandbox_file",
    filename: "test.txt",
    mimeType: "text/plain",
    dataBase64: "dGVzdA==",
    sizeBytes: 4,
    kind: "document",
    ...overrides,
  };
}

describe("validateDrafts", () => {
  test("accepts drafts within limits", () => {
    const drafts = [
      makeDraft({ filename: "a.txt" }),
      makeDraft({ filename: "b.txt" }),
    ];
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(2);
    expect(result.warnings).toHaveLength(0);
  });

  test("rejects oversized attachments", () => {
    const drafts = [
      makeDraft({
        filename: "big.bin",
        sizeBytes: MAX_ASSISTANT_ATTACHMENT_BYTES + 1,
      }),
    ];
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("big.bin");
    expect(result.warnings[0]).toContain("exceeds");
  });

  test("accepts many drafts without count limit", () => {
    const drafts = Array.from({ length: 20 }, (_, i) =>
      makeDraft({ filename: `file-${i}.txt` }),
    );
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(20);
    expect(result.warnings).toHaveLength(0);
  });

  test("rejects oversized while accepting all valid drafts", () => {
    const drafts = [
      makeDraft({
        filename: "big.bin",
        sizeBytes: MAX_ASSISTANT_ATTACHMENT_BYTES + 1,
      }),
      ...Array.from({ length: 10 }, (_, i) =>
        makeDraft({ filename: `ok-${i}.txt` }),
      ),
    ];
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(10);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("big.bin");
  });

  test("returns empty accepted for empty input", () => {
    const result = validateDrafts([]);
    expect(result.accepted).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  test("accepts a 75 MB attachment (under 100 MB limit)", () => {
    const drafts = [
      makeDraft({
        filename: "video.mov",
        sizeBytes: 75 * 1024 * 1024,
      }),
    ];
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(1);
    expect(result.warnings).toHaveLength(0);
  });

  test("rejects a 101 MB attachment with warning mentioning 100.0 MB limit", () => {
    const drafts = [
      makeDraft({
        filename: "huge.mov",
        sizeBytes: 101 * 1024 * 1024,
      }),
    ];
    const result = validateDrafts(drafts);
    expect(result.accepted).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("huge.mov");
    expect(result.warnings[0]).toContain("100.0 MB");
    expect(result.warnings[0]).toContain("limit");
  });
});

// ---------------------------------------------------------------------------
// cleanAssistantContent
// ---------------------------------------------------------------------------

describe("cleanAssistantContent", () => {
  test("strips directives from text blocks and returns them", () => {
    const content = [
      {
        type: "text",
        text: 'Here is the file:\n<cadet-attachment path="out.png" />',
      },
    ];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(1);
    expect(result.directives[0].path).toBe("out.png");
    expect(requireText(result.cleanedContent[0])).toBe("Here is the file:");
  });

  test("leaves non-text blocks unchanged", () => {
    const content = [
      { type: "tool_use", id: "t1", name: "read", input: {} },
      { type: "text", text: '<cadet-attachment path="x.pdf" />' },
    ];
    const result = cleanAssistantContent(content);

    expect(result.cleanedContent[0]).toEqual(content[0]);
    expect(result.directives).toHaveLength(1);
  });

  test("accumulates warnings for malformed tags", () => {
    const content = [
      { type: "text", text: '<cadet-attachment source="bad" path="x.txt" />' },
    ];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("invalid source");
  });

  test("preserves whitespace in plain text blocks without directives", () => {
    const content = [{ type: "text", text: "  Hello\n\n\n\nWorld  " }];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    // Text should be returned exactly as-is — no trimming or blank-line collapsing
    expect(requireText(result.cleanedContent[0])).toBe(
      "  Hello\n\n\n\nWorld  ",
    );
  });

  test("handles content with no text blocks", () => {
    const content = [{ type: "thinking", thinking: "hmm", signature: "sig" }];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.cleanedContent).toHaveLength(1);
  });

  test("drops Anthropic placeholder sentinel text blocks", () => {
    const content = [
      { type: "text", text: "\x00__PLACEHOLDER__[empty assistant turn]" },
      { type: "text", text: "\x00__PLACEHOLDER__[internal blocks omitted]" },
      { type: "text", text: "real text" },
      { type: "tool_use", id: "t1", name: "read", input: {} },
    ];
    const result = cleanAssistantContent(content);

    expect(result.cleanedContent).toHaveLength(2);
    expect(requireText(result.cleanedContent[0])).toBe("real text");
    expect(result.cleanedContent[1]).toMatchObject({ type: "tool_use" });
  });

  test("returns empty array when all text blocks are placeholder sentinels", () => {
    const content = [
      { type: "text", text: "\x00__PLACEHOLDER__[empty assistant turn]" },
    ];
    const result = cleanAssistantContent(content);

    expect(result.cleanedContent).toHaveLength(0);
  });

  test("drops placeholder sentinels even when the null-byte prefix is missing", () => {
    // Models sometimes echo the sentinel from input history without reproducing
    // the \x00 control character. The filter must catch both variants so
    // stripped-prefix echoes don't leak into persisted messages.
    const content = [
      { type: "text", text: "__PLACEHOLDER__[empty assistant turn]" },
      { type: "text", text: "__PLACEHOLDER__[internal blocks omitted]" },
      { type: "text", text: "real text" },
    ];
    const result = cleanAssistantContent(content);

    expect(result.cleanedContent).toHaveLength(1);
    expect(requireText(result.cleanedContent[0])).toBe("real text");
  });
});

// ---------------------------------------------------------------------------
// extractCadetLinks
// ---------------------------------------------------------------------------

describe("extractCadetLinks", () => {
  test("extracts workspace links", () => {
    const text =
      "Here is your report: [report.pdf](cadet://workspace/scratch/report.pdf)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("sandbox");
    expect(result.directiveRequests[0].path).toBe("scratch/report.pdf");
    expect(result.directiveRequests[0].filename).toBe("report.pdf");
  });

  test("extracts host links", () => {
    const text = "[doc.pdf](cadet://host/Users/me/doc.pdf)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("host");
    expect(result.directiveRequests[0].path).toBe("/Users/me/doc.pdf");
    expect(result.directiveRequests[0].filename).toBe("doc.pdf");
  });

  test("extracts multiple links", () => {
    const text = [
      "Here are the files:",
      "[a.png](cadet://workspace/scratch/a.png)",
      "[b.pdf](cadet://host/tmp/b.pdf)",
    ].join("\n");
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(2);
    expect(result.directiveRequests[0].source).toBe("sandbox");
    expect(result.directiveRequests[0].path).toBe("scratch/a.png");
    expect(result.directiveRequests[1].source).toBe("host");
    expect(result.directiveRequests[1].path).toBe("/tmp/b.pdf");
  });

  test("decodes URL-encoded spaces in workspace paths", () => {
    const text =
      "[file with spaces.txt](cadet://workspace/scratch/file%20with%20spaces.txt)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("sandbox");
    expect(result.directiveRequests[0].path).toBe(
      "scratch/file with spaces.txt",
    );
  });

  test("decodes URL-encoded spaces in host paths", () => {
    const text = "[my file.pdf](cadet://host/Users/me/my%20file.pdf)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("host");
    expect(result.directiveRequests[0].path).toBe("/Users/me/my file.pdf");
  });

  test("warns on malformed percent-encoding instead of throwing", () => {
    const text =
      "[100% complete.txt](cadet://workspace/scratch/100%25complete.txt)";
    const result = extractCadetLinks(text);

    // %25 decodes to %, so this should succeed
    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].path).toBe("scratch/100%complete.txt");
  });

  test("warns on malformed percent-encoding and skips the link", () => {
    const text = "[bad file](cadet://workspace/scratch/100%complete.txt)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(1);
    expect(result.parseWarnings[0]).toContain("malformed percent-encoding");
  });

  test("warns on empty workspace path", () => {
    const text = "[file](cadet://workspace/)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(1);
    expect(result.parseWarnings[0]).toContain("empty path");
  });

  test("warns on empty host path", () => {
    const text = "[file](cadet://host/)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(1);
    expect(result.parseWarnings[0]).toContain("empty path");
  });

  test("ignores non-cadet markdown links", () => {
    const text = "[link](https://example.com)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(0);
  });

  test("returns empty when no links present", () => {
    const text = "Just some plain text with no links.";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(0);
  });

  test("image form ignores alt text and falls back to path basename", () => {
    const text =
      "![A screenshot of the header](cadet://workspace/scratch/shot.png)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("sandbox");
    expect(result.directiveRequests[0].path).toBe("scratch/shot.png");
    // Alt text is a description, not a filename — falls back to basename.
    expect(result.directiveRequests[0].filename).toBeUndefined();
  });

  test("image form with empty alt still creates an attachment", () => {
    const text = "![](cadet://workspace/scratch/shot.png)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].path).toBe("scratch/shot.png");
    expect(result.directiveRequests[0].filename).toBeUndefined();
  });

  test("image form works for host links", () => {
    const text = "![a chart](cadet://host/Users/me/chart.png)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("host");
    expect(result.directiveRequests[0].path).toBe("/Users/me/chart.png");
    expect(result.directiveRequests[0].filename).toBeUndefined();
  });

  test("plain link retains its link text as the filename", () => {
    const text = "[report.pdf](cadet://workspace/scratch/report.pdf)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].filename).toBe("report.pdf");
  });

  test("plain link with empty text falls back to path basename", () => {
    const text = "[](cadet://workspace/scratch/report.pdf)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].path).toBe("scratch/report.pdf");
    expect(result.directiveRequests[0].filename).toBeUndefined();
  });

  test("mixes image and plain links in one message", () => {
    const text = [
      "Here is the chart ![the Q3 chart](cadet://workspace/scratch/chart.png)",
      "and the writeup [report.pdf](cadet://workspace/scratch/report.pdf)",
    ].join(" ");
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(2);
    expect(result.directiveRequests[0].path).toBe("scratch/chart.png");
    expect(result.directiveRequests[0].filename).toBeUndefined();
    expect(result.directiveRequests[1].path).toBe("scratch/report.pdf");
    expect(result.directiveRequests[1].filename).toBe("report.pdf");
  });

  test("image form decodes percent-encoded path", () => {
    const text = "![final](cadet://workspace/scratch/shot%20final.png)";
    const result = extractCadetLinks(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].path).toBe("scratch/shot final.png");
    expect(result.directiveRequests[0].filename).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// cleanAssistantContent — cadet:// links
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// stripCadetLinks
// ---------------------------------------------------------------------------

describe("stripCadetLinks", () => {
  test("replaces cadet:// links with their link text", () => {
    const text =
      "Here is the file: [report.pdf](cadet://workspace/scratch/report.pdf)";
    expect(stripCadetLinks(text)).toBe("Here is the file: report.pdf");
  });

  test("handles multiple links", () => {
    const text = [
      "[a.png](cadet://workspace/scratch/a.png)",
      "[b.pdf](cadet://host/tmp/b.pdf)",
    ].join(" and ");
    expect(stripCadetLinks(text)).toBe("a.png and b.pdf");
  });

  test("preserves text with no cadet links", () => {
    const text = "Plain text with [link](https://example.com)";
    expect(stripCadetLinks(text)).toBe(text);
  });

  test("handles link text that differs from path basename", () => {
    const text = "[Quarterly Report](cadet://workspace/scratch/report.pdf)";
    expect(stripCadetLinks(text)).toBe("Quarterly Report");
  });

  test("strips the leading `!` from image links, keeping only the alt text", () => {
    const text =
      "Here is the chart: ![the Q3 chart](cadet://workspace/scratch/chart.png)";
    expect(stripCadetLinks(text)).toBe("Here is the chart: the Q3 chart");
  });

  test("image link with empty alt collapses to empty string", () => {
    const text = "before ![](cadet://workspace/scratch/shot.png) after";
    expect(stripCadetLinks(text)).toBe("before  after");
  });

  test("handles a mix of image and plain links", () => {
    const text =
      "![chart](cadet://workspace/scratch/chart.png) and [report.pdf](cadet://host/tmp/report.pdf)";
    expect(stripCadetLinks(text)).toBe("chart and report.pdf");
  });
});

// ---------------------------------------------------------------------------
// incompleteCadetLinkSuffixLength
// ---------------------------------------------------------------------------

describe("incompleteCadetLinkSuffixLength", () => {
  const suffix = (text: string) =>
    text.slice(text.length - incompleteCadetLinkSuffixLength(text));

  test("returns 0 for text with no trailing link", () => {
    expect(incompleteCadetLinkSuffixLength("all done, no links here")).toBe(0);
  });

  test("returns 0 for a completed cadet link", () => {
    expect(
      incompleteCadetLinkSuffixLength(
        "see [report.pdf](cadet://workspace/scratch/report.pdf)",
      ),
    ).toBe(0);
  });

  test("returns 0 for a completed link followed by trailing text", () => {
    expect(
      incompleteCadetLinkSuffixLength(
        "[a.pdf](cadet://host/tmp/a.pdf) and more",
      ),
    ).toBe(0);
  });

  test.each([
    ["mid path", "grab [a.pdf](cadet://host/tmp/a"],
    ["at slash", "grab [a.pdf](cadet://host/"],
    ["at authority", "grab [a.pdf](cadet://host"],
    ["partial authority", "grab [a.pdf](cadet://ho"],
    ["partial scheme", "grab [a.pdf](cad"],
    ["open paren", "grab [a.pdf]("],
    ["closed label", "grab [a.pdf]"],
    ["open label", "grab [a.pd"],
  ])("withholds an in-progress cadet link (%s)", (_name, text) => {
    expect(suffix(text).startsWith("[")).toBe(true);
    expect(
      stripCadetLinks(
        text.slice(0, text.length - incompleteCadetLinkSuffixLength(text)),
      ),
    ).not.toContain("cadet://");
  });

  test("withholds only the trailing in-progress link, not an earlier complete one", () => {
    const text =
      "[done.pdf](cadet://host/tmp/done.pdf) then [next](cadet://workspace/scratch/n";
    expect(suffix(text)).toBe("[next](cadet://workspace/scratch/n");
  });

  test("stops withholding once the URL diverges from the cadet scheme", () => {
    expect(
      incompleteCadetLinkSuffixLength("see [site](https://example.com"),
    ).toBe(0);
  });

  test.each([
    ["image mid path", "look ![shot](cadet://workspace/scratch/sh"],
    ["image at bracket", "look !["],
    ["lone bang", "look !"],
  ])("withholds an in-progress image link (%s)", (_name, text) => {
    const held = incompleteCadetLinkSuffixLength(text);
    expect(held).toBeGreaterThan(0);
    // The withheld suffix always includes the leading `!` so a stray bang
    // never leaks ahead of the alt text.
    expect(suffix(text)).toContain("!");
    expect(stripCadetLinks(text.slice(0, text.length - held))).not.toContain(
      "cadet://",
    );
  });

  test("returns 0 for a completed image link", () => {
    expect(
      incompleteCadetLinkSuffixLength(
        "![shot](cadet://workspace/scratch/shot.png)",
      ),
    ).toBe(0);
  });

  test("does not withhold a `!` that is not at the end of the text", () => {
    expect(incompleteCadetLinkSuffixLength("wow! more text")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// cleanAssistantContent — cadet:// links
// ---------------------------------------------------------------------------

describe("cleanAssistantContent — cadet links", () => {
  test("extracts cadet:// links as directives without stripping them", () => {
    const content = [
      {
        type: "text",
        text: "Here is your file: [report.pdf](cadet://workspace/scratch/report.pdf)",
      },
    ];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(1);
    expect(result.directives[0].source).toBe("sandbox");
    expect(result.directives[0].path).toBe("scratch/report.pdf");
    // The link text is preserved (not stripped)
    expect(requireText(result.cleanedContent[0])).toContain(
      "[report.pdf](cadet://workspace/scratch/report.pdf)",
    );
  });

  test("handles both cadet links and legacy tags in the same text", () => {
    const content = [
      {
        type: "text",
        text: '[report.pdf](cadet://workspace/scratch/report.pdf)\n<cadet-attachment path="extra.png" />',
      },
    ];
    const result = cleanAssistantContent(content);

    expect(result.directives).toHaveLength(2);
    // cadet link is preserved, legacy tag is stripped
    expect(requireText(result.cleanedContent[0])).toContain(
      "[report.pdf](cadet://workspace/scratch/report.pdf)",
    );
    expect(requireText(result.cleanedContent[0])).not.toContain(
      "<cadet-attachment",
    );
  });
});

// ---------------------------------------------------------------------------
// drainDirectiveDisplayBuffer
// ---------------------------------------------------------------------------

describe("drainDirectiveDisplayBuffer", () => {
  test("strips complete valid directives from streamed text", () => {
    const input = 'Before <cadet-attachment path="out.png" /> After';
    const result = drainDirectiveDisplayBuffer(input);
    expect(result.emitText).toBe("Before  After");
    expect(result.bufferedRemainder).toBe("");
  });

  test("inserts space when inline directive is stripped with no surrounding whitespace", () => {
    const input = 'sentence.<cadet-attachment path="out.png" />Next sentence.';
    const result = drainDirectiveDisplayBuffer(input);
    expect(result.emitText).toBe("sentence. Next sentence.");
    expect(result.bufferedRemainder).toBe("");
  });

  test("does not insert space when stripped directive already has trailing whitespace", () => {
    const input = 'sentence. <cadet-attachment path="out.png" />Next sentence.';
    const result = drainDirectiveDisplayBuffer(input);
    expect(result.emitText).toBe("sentence. Next sentence.");
    expect(result.bufferedRemainder).toBe("");
  });

  test("does not insert space when stripped directive already has leading whitespace on next char", () => {
    const input = 'sentence.<cadet-attachment path="out.png" /> Next sentence.';
    const result = drainDirectiveDisplayBuffer(input);
    expect(result.emitText).toBe("sentence. Next sentence.");
    expect(result.bufferedRemainder).toBe("");
  });

  test("preserves invalid directives as plain text", () => {
    const input = 'Bad <cadet-attachment source="bad" path="x.txt" /> tag';
    const result = drainDirectiveDisplayBuffer(input);
    expect(result.emitText).toBe(input);
    expect(result.bufferedRemainder).toBe("");
  });

  test("buffers incomplete directives until completion", () => {
    const first = drainDirectiveDisplayBuffer(
      'Start <cadet-attachment path="file',
    );
    expect(first.emitText).toBe("Start ");
    expect(first.bufferedRemainder).toContain("<cadet-attachment");

    const second = drainDirectiveDisplayBuffer(
      first.bufferedRemainder + '.png" /> done',
    );
    expect(second.emitText).toBe(" done");
    expect(second.bufferedRemainder).toBe("");
  });

  test('buffers trailing partial prefix "<" split across chunks', () => {
    const result = drainDirectiveDisplayBuffer("Hello world<");
    expect(result.emitText).toBe("Hello world");
    expect(result.bufferedRemainder).toBe("<");
  });

  test('buffers trailing partial prefix "<cad" split across chunks', () => {
    const result = drainDirectiveDisplayBuffer("Some text<cad");
    expect(result.emitText).toBe("Some text");
    expect(result.bufferedRemainder).toBe("<cad");
  });

  test('buffers trailing partial prefix "<cadet-attachmen" (one char short)', () => {
    const result = drainDirectiveDisplayBuffer("Data <cadet-attachmen");
    expect(result.emitText).toBe("Data ");
    expect(result.bufferedRemainder).toBe("<cadet-attachmen");
  });

  test('does not buffer trailing "<" that is not a prefix of the tag', () => {
    // "<x" does not match any prefix of "<cadet-attachment"
    const result = drainDirectiveDisplayBuffer("Hello<x");
    expect(result.emitText).toBe("Hello<x");
    expect(result.bufferedRemainder).toBe("");
  });

  test("partial prefix reassembles into a complete directive across chunks", () => {
    const first = drainDirectiveDisplayBuffer("Before <cadet-at");
    expect(first.emitText).toBe("Before ");
    expect(first.bufferedRemainder).toBe("<cadet-at");

    const second = drainDirectiveDisplayBuffer(
      first.bufferedRemainder + 'tachment path="out.png" /> After',
    );
    expect(second.emitText).toBe(" After");
    expect(second.bufferedRemainder).toBe("");
  });

  test("emits everything when text has no partial prefix", () => {
    const result = drainDirectiveDisplayBuffer("No special chars here");
    expect(result.emitText).toBe("No special chars here");
    expect(result.bufferedRemainder).toBe("");
  });
});

// ---------------------------------------------------------------------------
// contentBlocksToDrafts
// ---------------------------------------------------------------------------

describe("contentBlocksToDrafts", () => {
  test("converts image content block to draft", () => {
    const blocks = [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0K" },
      },
    ];
    const drafts = contentBlocksToDrafts(blocks);

    expect(drafts).toHaveLength(1);
    expect(drafts[0].sourceType).toBe("tool_block");
    expect(drafts[0].filename).toBe("tool-output.png");
    expect(drafts[0].mimeType).toBe("image/png");
    expect(drafts[0].kind).toBe("image");
  });

  test("converts file content block to draft", () => {
    const blocks = [
      {
        type: "file",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: "JVBER",
          filename: "report.pdf",
        },
      },
    ];
    const drafts = contentBlocksToDrafts(blocks);

    expect(drafts).toHaveLength(1);
    expect(drafts[0].sourceType).toBe("tool_block");
    expect(drafts[0].filename).toBe("report.pdf");
    expect(drafts[0].kind).toBe("document");
  });

  test("skips non-image/file blocks", () => {
    const blocks = [
      { type: "text", text: "hello" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "/9j/" },
      },
    ];
    const drafts = contentBlocksToDrafts(blocks);

    expect(drafts).toHaveLength(1);
    expect(drafts[0].mimeType).toBe("image/jpeg");
  });

  test("returns empty for empty input", () => {
    expect(contentBlocksToDrafts([])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// deduplicateDrafts
// ---------------------------------------------------------------------------

describe("validateDrafts with reversed tool drafts", () => {
  test("all tool screenshots accepted after reversing", () => {
    const totalScreenshots = 8;
    const toolDrafts = Array.from({ length: totalScreenshots }, (_, i) =>
      makeDraft({
        sourceType: "tool_block",
        filename: `screenshot-step-${i}.png`,
        mimeType: "image/png",
        kind: "image",
        dataBase64: `data${i}`,
      }),
    );

    toolDrafts.reverse();

    const result = validateDrafts(toolDrafts);
    expect(result.accepted).toHaveLength(totalScreenshots);
    expect(result.warnings).toHaveLength(0);
  });
});

describe("deduplicateDrafts", () => {
  test("removes exact duplicates with same filename and content", () => {
    const d = makeDraft({
      filename: "same.txt",
      dataBase64: "AAAA".repeat(20),
    });
    const result = deduplicateDrafts([
      d,
      { ...d },
      makeDraft({ filename: "other.txt" }),
    ]);

    expect(result).toHaveLength(2);
    expect(result[0].filename).toBe("same.txt");
    expect(result[1].filename).toBe("other.txt");
  });

  test("drops tool_block duplicate when directive has same content", () => {
    // Simulates directive tag ("chart.png") + auto-converted tool block
    // ("tool-output.png") for the same file data — the directive draft
    // should win because it appears first in the merged array.
    const data = "AAAA".repeat(20);
    const directive = makeDraft({
      sourceType: "sandbox_file",
      filename: "chart.png",
      dataBase64: data,
    });
    const toolBlock = makeDraft({
      sourceType: "tool_block",
      filename: "tool-output.png",
      dataBase64: data,
    });
    const result = deduplicateDrafts([directive, toolBlock]);

    expect(result).toHaveLength(1);
    expect(result[0].filename).toBe("chart.png");
  });

  test("keeps non-tool drafts with different filenames but identical content", () => {
    // Two distinct files that happen to have the same bytes (e.g. empty
    // files, or before.json / after.json with identical content) should
    // both be kept.
    const data = "AAAA".repeat(20);
    const d1 = makeDraft({
      sourceType: "sandbox_file",
      filename: "before.json",
      dataBase64: data,
    });
    const d2 = makeDraft({
      sourceType: "sandbox_file",
      filename: "after.json",
      dataBase64: data,
    });
    const result = deduplicateDrafts([d1, d2]);

    expect(result).toHaveLength(2);
    expect(result[0].filename).toBe("before.json");
    expect(result[1].filename).toBe("after.json");
  });

  test("keeps drafts with same filename but different content", () => {
    const d1 = makeDraft({
      filename: "file.txt",
      dataBase64: "AAAA".repeat(20),
    });
    const d2 = makeDraft({
      filename: "file.txt",
      dataBase64: "BBBB".repeat(20),
    });
    const result = deduplicateDrafts([d1, d2]);

    expect(result).toHaveLength(2);
  });

  test("keeps drafts with same filename and same prefix but different content", () => {
    // Shared 64-char prefix but different suffix — old prefix-based dedup
    // would incorrectly drop the second draft.
    const sharedPrefix = "A".repeat(64);
    const d1 = makeDraft({
      filename: "tool-output.png",
      dataBase64: sharedPrefix + "XXXX",
    });
    const d2 = makeDraft({
      filename: "tool-output.png",
      dataBase64: sharedPrefix + "YYYY",
    });
    const result = deduplicateDrafts([d1, d2]);

    expect(result).toHaveLength(2);
  });

  test("returns empty for empty input", () => {
    expect(deduplicateDrafts([])).toHaveLength(0);
  });
});

// Use realpath to avoid macOS /tmp → /private/tmp symlink mismatches
const RAW_TEST_DIR = join(tmpdir(), `cadet-sandbox-test-${Date.now()}`);
mkdirSync(RAW_TEST_DIR, { recursive: true });
const TEST_DIR = realpathSync(RAW_TEST_DIR);

// ---------------------------------------------------------------------------
// parseDirectives
// ---------------------------------------------------------------------------

describe("parseDirectives", () => {
  test("parses a single sandbox directive with all attributes", () => {
    const text =
      'Here is the report:\n<cadet-attachment source="sandbox" path="output/report.pdf" filename="report.pdf" mime_type="application/pdf" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0]).toEqual({
      source: "sandbox",
      path: "output/report.pdf",
      filename: "report.pdf",
      mimeType: "application/pdf",
      filenameSource: "explicit",
    });
    expect(result.cleanText).toBe("Here is the report:");
    expect(result.parseWarnings).toHaveLength(0);
  });

  test("defaults source to sandbox when omitted", () => {
    const text = '<cadet-attachment path="chart.png" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("sandbox");
  });

  test("parses host source", () => {
    const text = '<cadet-attachment source="host" path="/Users/me/doc.pdf" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("host");
    expect(result.directiveRequests[0].path).toBe("/Users/me/doc.pdf");
  });

  test("leaves optional filename and mime_type undefined when absent", () => {
    const text = '<cadet-attachment path="file.txt" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests[0].filename).toBeUndefined();
    expect(result.directiveRequests[0].mimeType).toBeUndefined();
  });

  test("parses multiple directives preserving order", () => {
    const text = [
      "Results:",
      '<cadet-attachment path="a.png" />',
      "And also:",
      '<cadet-attachment path="b.pdf" />',
    ].join("\n");

    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(2);
    expect(result.directiveRequests[0].path).toBe("a.png");
    expect(result.directiveRequests[1].path).toBe("b.pdf");
    expect(result.cleanText).toBe("Results:\n\nAnd also:");
  });

  test("rejects directive without path attribute", () => {
    const text = '<cadet-attachment source="sandbox" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(1);
    expect(result.parseWarnings[0]).toContain('missing required "path"');
    // Malformed tag preserved in text
    expect(result.cleanText).toContain("<cadet-attachment");
  });

  test("rejects directive with invalid source value", () => {
    const text = '<cadet-attachment source="cloud" path="x.txt" />';
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(1);
    expect(result.parseWarnings[0]).toContain('invalid source="cloud"');
    expect(result.cleanText).toContain("<cadet-attachment");
  });

  test("handles mixed valid and invalid directives", () => {
    const text = [
      '<cadet-attachment path="good.png" />',
      '<cadet-attachment source="nope" path="bad.txt" />',
      '<cadet-attachment path="also-good.pdf" />',
    ].join("\n");

    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(2);
    expect(result.directiveRequests[0].path).toBe("good.png");
    expect(result.directiveRequests[1].path).toBe("also-good.pdf");
    expect(result.parseWarnings).toHaveLength(1);
  });

  test("returns original text when no directives present", () => {
    const text = "Hello world, no attachments here.";
    const result = parseDirectives(text);

    expect(result.cleanText).toBe(text);
    expect(result.directiveRequests).toHaveLength(0);
    expect(result.parseWarnings).toHaveLength(0);
  });

  test("preserves whitespace when no directives are present", () => {
    const text = "\n  Leading space\n\n\n\nTrailing space  \n";
    const result = parseDirectives(text);

    expect(result.cleanText).toBe(text);
    expect(result.directiveRequests).toHaveLength(0);
  });

  test("preserves non-self-closing tags as plain text", () => {
    const text = '<cadet-attachment path="file.txt">content</cadet-attachment>';
    const result = parseDirectives(text);

    // The regex only matches self-closing tags, so non-self-closing is not matched
    expect(result.directiveRequests).toHaveLength(0);
    expect(result.cleanText).toContain("content</cadet-attachment>");
  });

  test("handles single-quoted attributes", () => {
    const text =
      "<cadet-attachment path='report.pdf' filename='my report.pdf' />";
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].path).toBe("report.pdf");
    expect(result.directiveRequests[0].filename).toBe("my report.pdf");
  });

  test("collapses excess blank lines after tag removal", () => {
    const text = 'Before\n\n<cadet-attachment path="x.png" />\n\n\nAfter';
    const result = parseDirectives(text);

    // Should not have triple+ newlines
    expect(result.cleanText).not.toMatch(/\n{3,}/);
    expect(result.cleanText).toBe("Before\n\nAfter");
  });

  test("handles directive with multiline attributes", () => {
    const text = [
      "<cadet-attachment",
      '  source="host"',
      '  path="/tmp/data.csv"',
      '  mime_type="text/csv"',
      "/>",
    ].join("\n");
    const result = parseDirectives(text);

    expect(result.directiveRequests).toHaveLength(1);
    expect(result.directiveRequests[0].source).toBe("host");
    expect(result.directiveRequests[0].path).toBe("/tmp/data.csv");
    expect(result.directiveRequests[0].mimeType).toBe("text/csv");
  });
});

// ---------------------------------------------------------------------------
// resolveSandboxDirective
// ---------------------------------------------------------------------------

describe("resolveSandboxDirective", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "sub"), { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function makeDirective(
    overrides: Partial<DirectiveRequest> = {},
  ): DirectiveRequest {
    return {
      source: "sandbox",
      path: "hello.txt",
      filename: undefined,
      mimeType: undefined,
      ...overrides,
    };
  }

  test("resolves a valid sandbox file to a draft", () => {
    const filePath = join(TEST_DIR, "hello.txt");
    writeFileSync(filePath, "hello world");

    const result = resolveSandboxDirective(
      makeDirective({ path: "hello.txt" }),
      TEST_DIR,
    );

    expect(result.draft).not.toBeNull();
    expect(result.warning).toBeNull();
    expect(result.draft!.sourceType).toBe("sandbox_file");
    expect(result.draft!.filename).toBe("hello.txt");
    expect(result.draft!.mimeType).toBe("text/plain");
    expect(result.draft!.sizeBytes).toBe(11);
    expect(result.draft!.kind).toBe("document");
    // The resolved path, not the named one: callers that surface the file
    // need to know where it actually is.
    expect(result.draft!.sourcePath).toBe(filePath);
  });

  test("uses directive filename override when provided", () => {
    writeFileSync(join(TEST_DIR, "data.txt"), "content");

    const result = resolveSandboxDirective(
      makeDirective({ path: "data.txt", filename: "custom-name.txt" }),
      TEST_DIR,
    );

    expect(result.draft!.filename).toBe("custom-name.txt");
  });

  test("uses directive mimeType override when provided", () => {
    writeFileSync(join(TEST_DIR, "data.bin"), Buffer.from([1, 2, 3]));

    const result = resolveSandboxDirective(
      makeDirective({ path: "data.bin", mimeType: "application/x-custom" }),
      TEST_DIR,
    );

    expect(result.draft!.mimeType).toBe("application/x-custom");
  });

  test("infers MIME type from extension", () => {
    writeFileSync(
      join(TEST_DIR, "image.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );

    const result = resolveSandboxDirective(
      makeDirective({ path: "image.png" }),
      TEST_DIR,
    );

    expect(result.draft!.mimeType).toBe("image/png");
    expect(result.draft!.kind).toBe("image");
  });

  test("rejects paths that escape sandbox boundary", () => {
    const result = resolveSandboxDirective(
      makeDirective({ path: "../../etc/passwd" }),
      TEST_DIR,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("outside the working directory");
  });

  test("warns when file does not exist", () => {
    const result = resolveSandboxDirective(
      makeDirective({ path: "nonexistent.txt" }),
      TEST_DIR,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("file not found");
  });

  test("warns when path is a directory", () => {
    const result = resolveSandboxDirective(
      makeDirective({ path: "sub" }),
      TEST_DIR,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("not a regular file");
  });

  test("resolves relative subdirectory paths", () => {
    writeFileSync(join(TEST_DIR, "sub", "nested.json"), '{"key":"value"}');

    const result = resolveSandboxDirective(
      makeDirective({ path: "sub/nested.json" }),
      TEST_DIR,
    );

    expect(result.draft).not.toBeNull();
    expect(result.draft!.filename).toBe("nested.json");
    expect(result.draft!.mimeType).toBe("application/json");
  });

  test("base64 encodes file content correctly", () => {
    const content = "test content";
    writeFileSync(join(TEST_DIR, "test.txt"), content);

    const result = resolveSandboxDirective(
      makeDirective({ path: "test.txt" }),
      TEST_DIR,
    );

    expect(result.draft).not.toBeNull();
    const decoded = Buffer.from(result.draft!.dataBase64, "base64").toString(
      "utf-8",
    );
    expect(decoded).toBe(content);
  });
});

// ---------------------------------------------------------------------------
// resolveHostDirective
// ---------------------------------------------------------------------------

describe("resolveHostDirective", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "host-sub"), { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function makeHostDirective(
    overrides: Partial<DirectiveRequest> = {},
  ): DirectiveRequest {
    return {
      source: "host",
      path: join(TEST_DIR, "doc.txt"),
      filename: undefined,
      mimeType: undefined,
      ...overrides,
    };
  }

  const alwaysApprove = async () => true;
  const alwaysDeny = async () => false;

  test("resolves an approved host file to a draft", async () => {
    const filePath = join(TEST_DIR, "doc.txt");
    writeFileSync(filePath, "host content");

    const result = await resolveHostDirective(
      makeHostDirective(),
      alwaysApprove,
    );

    expect(result.draft).not.toBeNull();
    expect(result.warning).toBeNull();
    expect(result.draft!.sourceType).toBe("host_file");
    expect(result.draft!.filename).toBe("doc.txt");
    expect(result.draft!.mimeType).toBe("text/plain");
    expect(result.draft!.sizeBytes).toBe(12);
    expect(result.draft!.sourcePath).toBe(filePath);
  });

  test("skips when user denies", async () => {
    writeFileSync(join(TEST_DIR, "secret.txt"), "private");

    const result = await resolveHostDirective(
      makeHostDirective({ path: join(TEST_DIR, "secret.txt") }),
      alwaysDeny,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("access denied by user");
  });

  test("rejects relative paths", async () => {
    const result = await resolveHostDirective(
      makeHostDirective({ path: "relative/path.txt" }),
      alwaysApprove,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("must be absolute");
  });

  test("warns when file does not exist", async () => {
    const result = await resolveHostDirective(
      makeHostDirective({ path: join(TEST_DIR, "nonexistent.txt") }),
      alwaysApprove,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("file not found");
  });

  test("warns when path is a directory", async () => {
    const result = await resolveHostDirective(
      makeHostDirective({ path: join(TEST_DIR, "host-sub") }),
      alwaysApprove,
    );

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("not a regular file");
  });

  test("uses directive filename and mimeType overrides", async () => {
    writeFileSync(join(TEST_DIR, "data.bin"), Buffer.from([1, 2, 3]));

    const result = await resolveHostDirective(
      makeHostDirective({
        path: join(TEST_DIR, "data.bin"),
        filename: "custom.dat",
        mimeType: "application/x-custom",
      }),
      alwaysApprove,
    );

    expect(result.draft!.filename).toBe("custom.dat");
    expect(result.draft!.mimeType).toBe("application/x-custom");
  });

  test("handles approval callback error gracefully", async () => {
    writeFileSync(join(TEST_DIR, "doc.txt"), "content");

    const failApprove = async () => {
      throw new Error("connection lost");
    };
    const result = await resolveHostDirective(makeHostDirective(), failApprove);

    expect(result.draft).toBeNull();
    expect(result.warning).toContain("approval request failed");
  });

  test("calls approve with the resolved absolute path", async () => {
    writeFileSync(join(TEST_DIR, "doc.txt"), "content");

    let approvedPath = "";
    const captureApprove = async (p: string) => {
      approvedPath = p;
      return true;
    };

    await resolveHostDirective(makeHostDirective(), captureApprove);

    expect(approvedPath).toBe(join(TEST_DIR, "doc.txt"));
  });
});
