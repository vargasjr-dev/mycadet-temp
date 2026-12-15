import { describe, expect, test } from "bun:test";

import { explicitTools } from "./tool-manifest.js";

describe("UI surface tool registration", () => {
  test("registers only the base UI surface tools", () => {
    const uiToolNames = explicitTools
      .map((tool) => tool.name)
      .filter((name) => name?.startsWith("ui_"));
    expect(uiToolNames).toEqual(["ui_show", "ui_update", "ui_dismiss"]);
  });
});
