import { describe, expect, test } from "bun:test";

import * as facade from "./plugin-facade.js";

describe("plugin index facade guard", () => {
  test("index/query/get/remove reject outside any plugin context", async () => {
    await expect(facade.indexDocument("x")).rejects.toThrow(
      /active plugin execution context/,
    );
    await expect(facade.queryIndex("x")).rejects.toThrow(
      /active plugin execution context/,
    );
    await expect(facade.getDocument("d")).rejects.toThrow(
      /active plugin execution context/,
    );
    await expect(facade.removeDocument("d")).rejects.toThrow(
      /active plugin execution context/,
    );
  });
});
