import { describe, expect, test } from "bun:test";

import { isSideEffectTool } from "./side-effects.js";

describe("isSideEffectTool", () => {
  describe("returns true for side-effect tools", () => {
    const sideEffectTools = [
      "file_write",
      "file_edit",
      "host_file_write",
      "host_file_edit",
      "bash",
      "host_bash",
      "web_fetch",
      "schedule_create",
      "schedule_update",
      "schedule_delete",
    ];

    for (const toolName of sideEffectTools) {
      test(toolName, () => {
        expect(isSideEffectTool(toolName)).toBe(true);
      });
    }
  });

  describe("returns false for non-side-effect tools", () => {
    const readOnlyTools = [
      "file_read",
      "memory_recall",
      "memory_manage",
      "web_search",
      "browser_navigate",
      "browser_click",
      "browser_type",
      "browser_press_key",
      "browser_close",
      "browser_attach",
      "browser_detach",
      "browser_fill_credential",
      "browser_snapshot",
      "browser_screenshot",
      "browser_wait_for",
      "browser_extract",
      "skill_load",
      "schedule_list",
    ];

    for (const toolName of readOnlyTools) {
      test(toolName, () => {
        expect(isSideEffectTool(toolName)).toBe(false);
      });
    }
  });

  test("returns false for unknown tool names", () => {
    expect(isSideEffectTool("nonexistent_tool")).toBe(false);
    expect(isSideEffectTool("")).toBe(false);
  });
});
