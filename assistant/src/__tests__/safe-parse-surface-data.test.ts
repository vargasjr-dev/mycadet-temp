import { describe, expect, test } from "bun:test";

import { safeParseSurfaceData } from "../api/surfaces.js";

describe("safeParseSurfaceData", () => {
  test("parses a known surface type through its canonical schema", () => {
    expect(safeParseSurfaceData("copy_block", { text: "hello" })).toEqual({
      text: "hello",
    });
  });

  test("returns undefined (never throws) for an out-of-enum surface type", () => {
    const unknownType = "future_widget";
    expect(() =>
      safeParseSurfaceData(unknownType, { any: "data" }),
    ).not.toThrow();
    expect(safeParseSurfaceData(unknownType, { any: "data" })).toBeUndefined();
  });
});
