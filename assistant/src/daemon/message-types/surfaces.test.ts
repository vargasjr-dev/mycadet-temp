import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../../api/index.js";
import { SurfaceType, WorkResultSurfaceData } from "../../api/surfaces.js";
import { uiShowTool } from "../../tools/ui-surface/definitions.js";
import { uiShowTeachingError } from "../../tools/ui-surface/surface-shape-docs.js";
import type { Conversation } from "../conversation.js";
import {
  buildCompletionSummary,
  createSurfaceMutex,
  surfaceProxyResolver,
} from "../conversation-surfaces.js";
import {
  INTERACTIVE_SURFACE_TYPES,
  UiSurfaceShow,
  UiSurfaceShowFileUpload,
  UiSurfaceShowWorkResult,
} from "./surfaces.js";

function makeContext(sent: AssistantEvent[] = []): Conversation {
  return asConversation({
    conversationId: "session-1",
    emit: (msg) => sent.push(msg),
    pendingSurfaceActions: new Map<string, { surfaceType: SurfaceType }>(),
    lastSurfaceAction: new Map<
      string,
      { actionId: string; data?: Record<string, unknown> }
    >(),
    surfaceState: new Map(),
    surfaceUndoStacks: new Map<string, string[]>(),
    accumulatedSurfaceState: new Map<string, Record<string, unknown>>(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],
    isProcessing: () => false,
    enqueueMessage: () => ({ queued: false, requestId: "req-1" }),
    getQueueDepth: () => 0,
    processMessage: async () => "ok",
    withSurface: createSurfaceMutex(),
  });
}

function getSurfaceTypeEnum(): string[] {
  return z
    .looseObject({
      properties: z.looseObject({
        surface_type: z.looseObject({ enum: z.array(z.string()) }),
      }),
    })
    .parse(uiShowTool.input_schema).properties.surface_type.enum;
}

describe("choice and copy_block surface definitions", () => {
  test("ui_show advertises the new surface types", () => {
    expect(getSurfaceTypeEnum()).toContain("choice");
    expect(getSurfaceTypeEnum()).toContain("copy_block");
    expect(uiShowTool.description).toContain("recommended");
    expect(uiShowTool.description).toContain("visible copy button");
  });

  test("choice is interactive but copy_block is display-only", () => {
    expect(INTERACTIVE_SURFACE_TYPES).toContain("choice");
    expect(INTERACTIVE_SURFACE_TYPES).not.toContain("copy_block");
  });
});

describe("choice and copy_block surface proxying", () => {
  test("ui_show normalizes choice options and creates recommended action payloads", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "choice",
      title: "Pick a next move",
      data: {
        description: "Choose where to start.",
        options: [
          {
            id: "clean-inbox",
            title: "Clean up my inbox",
            description: "Triage unread mail and archive noise.",
            recommended: true,
            data: { outcome: "inbox_cleanup" },
          },
          { id: "plan-week", title: "Plan my week" },
          { id: "", title: "Ignored" },
        ],
      },
    });

    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBe(true);

    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "choice") {
      return;
    }

    const data = showMessage.data;
    expect(data.options.map((option) => option.id)).toEqual([
      "clean-inbox",
      "plan-week",
    ]);
    expect(data.options[0].recommended).toBe(true);
    expect(showMessage.actions?.[0]).toEqual({
      id: "clean-inbox",
      label: "Clean up my inbox",
      style: "primary",
      data: {
        choiceId: "clean-inbox",
        choiceTitle: "Clean up my inbox",
        selectedIds: ["clean-inbox"],
        selectedTitles: ["Clean up my inbox"],
        choiceDescription: "Triage unread mail and archive noise.",
        recommended: true,
        outcome: "inbox_cleanup",
      },
    });
    expect(ctx.pendingSurfaceActions.get(showMessage.surfaceId)).toEqual({
      surfaceType: "choice",
    });
  });

  test("ui_show rejects choice surfaces without valid options", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "choice",
      data: { options: [{ id: "", title: "Missing id" }] },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "choice surfaces require at least one option",
    );
    expect(sent).toHaveLength(0);
  });

  test("ui_show passes copy_block data through without awaiting action", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "copy_block",
      data: {
        text: "Paste this prompt into another assistant.",
        label: "Port prompt",
        language: "text",
      },
    });

    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBeUndefined();

    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "copy_block") {
      return;
    }

    expect(showMessage.data).toEqual({
      text: "Paste this prompt into another assistant.",
      label: "Port prompt",
      language: "text",
    });
    expect(ctx.pendingSurfaceActions.has(showMessage.surfaceId)).toBe(false);
  });

  test("ui_show recovers copy_block data sent as a JSON-encoded string", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "copy_block",
      data: JSON.stringify({ text: "bunx cadet doctor", label: "Command" }),
    });

    expect(result.isError).toBe(false);

    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "copy_block") {
      return;
    }
    expect(showMessage.data).toEqual({
      text: "bunx cadet doctor",
      label: "Command",
    });
  });

  test("ui_show recovers copy_block fields placed at the top level of the input", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "copy_block",
      text: "ssh user@example.com",
      label: "SSH",
      data: {},
    });

    expect(result.isError).toBe(false);

    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "copy_block") {
      return;
    }
    expect(showMessage.data).toEqual({
      text: "ssh user@example.com",
      label: "SSH",
    });
  });

  test("ui_show rejects an unknown surface_type with the valid values", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "copyblock",
      data: { text: "hello" },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContain('"copyblock" is not a valid surface_type');
    expect(result.content).toContain("copy_block");
    expect(sent).toHaveLength(0);
  });

  test("ui_show rejects daemon-internal surface types and omits them from the valid list", async () => {
    for (const internalType of ["skill_card", "call_summary"]) {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: internalType,
        data: { anything: true },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        `"${internalType}" is not a valid surface_type`,
      );
      // The advertised valid list must never enumerate the internal types
      // (the leading echo of the rejected input naming it is expected).
      const validList =
        typeof result.content === "string"
          ? (result.content.split("Valid surface_type values:")[1] ?? "")
          : "";
      expect(validList).not.toContain("skill_card");
      expect(validList).not.toContain("call_summary");
      expect(sent).toHaveLength(0);
    }
  });

  test("ui_show teaching guard accepts copy_block text at the top level of the input", () => {
    const teachingError = uiShowTeachingError({
      surface_type: "copy_block",
      text: "bunx cadet doctor",
      data: {},
    });
    expect(teachingError).toBeNull();
  });

  test("uiShowTool.execute renders a copy_block whose text is at the top level", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);
    const result = await uiShowTool.execute(
      { surface_type: "copy_block", text: "bunx cadet doctor", data: {} },
      {
        conversationId: ctx.conversationId,
        workingDir: ctx.workingDir ?? "/tmp",
        trustClass: "guardian",
        proxyToolResolver: (toolName, input) =>
          surfaceProxyResolver(ctx, toolName, input),
      },
    );

    expect(result.isError).toBe(false);
    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "copy_block") {
      return;
    }
    expect(showMessage.data).toEqual({ text: "bunx cadet doctor" });
  });

  test("uiShowTool.execute renders a dynamic_page whose html is at the top level", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);
    const result = await uiShowTool.execute(
      { surface_type: "dynamic_page", html: "<p>hello</p>", data: {} },
      {
        conversationId: ctx.conversationId,
        workingDir: ctx.workingDir ?? "/tmp",
        trustClass: "guardian",
        proxyToolResolver: (toolName, input) =>
          surfaceProxyResolver(ctx, toolName, input),
      },
    );

    expect(result.isError).toBe(false);
    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "dynamic_page") {
      return;
    }
    expect(showMessage.data.html).toBe("<p>hello</p>");
  });

  test("ui_show teaching guard accepts JSON-string copy_block data with text", () => {
    const teachingError = uiShowTeachingError({
      surface_type: "copy_block",
      data: JSON.stringify({ text: "populated" }),
    });
    expect(teachingError).toBeNull();
  });

  test("ui_show teaching guard still flags copy_block without text", () => {
    const teachingError = uiShowTeachingError({
      surface_type: "copy_block",
      data: { label: "Command" },
    });
    expect(teachingError).toContain("`data.text` must be a non-empty string");
  });

  test("choice completion summary names multi-select choices", () => {
    expect(
      buildCompletionSummary("choice", "submit", {
        selectedIds: ["a", "b"],
        selectedTitles: ["Clean up my inbox", "Plan my week"],
      }),
    ).toBe('User chose 2 options: "Clean up my inbox", "Plan my week"');
  });
});

describe("UiSurfaceShowFileUpload structure", () => {
  test("can construct a well-typed UiSurfaceShowFileUpload object", () => {
    const msg: UiSurfaceShowFileUpload = {
      type: "ui_surface_show",
      conversationId: "session-abc",
      surfaceId: "surface-123",
      surfaceType: "file_upload",
      title: "File Request",
      data: { prompt: "Share a screenshot" },
    };

    expect(msg.type).toBe("ui_surface_show");
    expect(msg.surfaceType).toBe("file_upload");
    expect(msg.data.prompt).toBe("Share a screenshot");
    expect(msg.title).toBe("File Request");
    expect(msg.conversationId).toBe("session-abc");
    expect(msg.surfaceId).toBe("surface-123");
  });
});

// ---------------------------------------------------------------------------
// Interactivity
// ---------------------------------------------------------------------------

describe("file_upload interactivity", () => {
  test("file_upload is in the interactive surface types list", () => {
    expect(INTERACTIVE_SURFACE_TYPES).toContain("file_upload");
  });
});

describe("work_result surface protocol", () => {
  test("accepts the structured work result data shape", () => {
    const data: WorkResultSurfaceData = {
      eyebrow: "Moment 1 output",
      status: "partial",
      summary: "Archived low-signal mail and left two threads for review.",
      metrics: [
        { label: "Archived", value: 31, tone: "positive" },
        { label: "Skipped", value: 2, detail: "Needs review", tone: "warning" },
      ],
      sections: [
        {
          id: "attention",
          title: "Needs attention",
          type: "items",
          items: [
            {
              id: "contract",
              title: "Contract follow-up",
              description: "Needs a reply today.",
              status: "Reply today",
              tone: "warning",
              metadata: [{ label: "Mailbox", value: "Work" }],
            },
          ],
        },
        {
          id: "rewrite",
          title: "Important rewrite",
          type: "diff",
          diffs: [
            {
              label: "Executive ask",
              before: "Consider launching when ready.",
              after: "Approve a limited beta next week.",
            },
          ],
        },
      ],
    };

    const msg: UiSurfaceShowWorkResult = {
      type: "ui_surface_show",
      conversationId: "session-1",
      surfaceId: "surface-1",
      surfaceType: "work_result",
      title: "Inbox cleaned up",
      data,
    };

    expect(msg.surfaceType).toBe("work_result");
    expect(msg.data.metrics?.[0].value).toBe(31);
    expect(msg.data.sections?.[1].type).toBe("diff");
  });

  test("ui_show advertises work_result as display-only by default", () => {
    expect(getSurfaceTypeEnum()).toContain("work_result");
    expect(uiShowTool.description).toContain("work_result");
    expect(uiShowTool.description).toContain("structured receipt");
    expect(INTERACTIVE_SURFACE_TYPES).not.toContain("work_result");
  });

  test("ui_show can emit a work_result surface", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "work_result",
      title: "Inbox cleaned up",
      data: {
        status: "completed",
        summary: "Archived newsletters and surfaced reply threads.",
        metrics: [{ label: "Archived", value: 31, tone: "positive" }],
      },
    });

    expect(result.isError).toBe(false);
    expect(result.yieldToUser).toBeUndefined();

    const showMessage = sent.find(
      (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
    );
    expect(showMessage).toBeDefined();
    if (!showMessage || showMessage.surfaceType !== "work_result") {
      return;
    }

    expect(showMessage.title).toBe("Inbox cleaned up");
    expect(showMessage.data.summary).toBe(
      "Archived newsletters and surfaced reply threads.",
    );
    expect(showMessage.data.metrics?.[0]).toEqual({
      label: "Archived",
      value: 31,
      tone: "positive",
    });
    expect(ctx.pendingSurfaceActions.has(showMessage.surfaceId)).toBe(false);
  });
});
