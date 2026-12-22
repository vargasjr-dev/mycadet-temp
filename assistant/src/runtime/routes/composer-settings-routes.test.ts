import { beforeEach, expect, test } from "bun:test";

import { captureSyncEvents } from "../../__tests__/helpers/capture-broadcasts.js";
import { readComposerPreferences } from "../../config/composer-preferences.js";

const invalidations: Array<{ tags: string[]; originClientId?: string }> = [];
captureSyncEvents((tags, originClientId) => {
  invalidations.push({ tags, originClientId });
});
const { ROUTES } = await import("./composer-settings-routes.js");
const get = ROUTES.find((route) => route.method === "GET")!;
const patch = ROUTES.find((route) => route.method === "PATCH")!;
beforeEach(() => {
  invalidations.length = 0;
});
test("uses the caller identity and emits value-free invalidation after saving", async () => {
  await patch.handler({
    headers: {
      "x-cadet-actor-principal-id": "user-1",
      "x-cadet-client-id": "client-1",
    },
    body: { lastAutonomy: "low" },
  });
  expect(readComposerPreferences("user-1").lastAutonomy).toBe("low");
  expect(invalidations).toEqual([
    {
      tags: ["assistant:self:composerPreferences"],
      originClientId: "client-1",
    },
  ]);
  const result = await get.handler({
    headers: { "x-cadet-actor-principal-id": "user-2" },
  });
  expect(result).toMatchObject({ preferences: { lastAutonomy: null } });
});
test("refuses preferences with no resolved identity", async () => {
  await expect(get.handler({})).rejects.toThrow("signed-in user");
  expect(invalidations).toEqual([]);
});
test("the body cannot select another user's preferences", async () => {
  await expect(
    patch.handler({
      headers: { "x-cadet-actor-principal-id": "caller" },
      body: { principalId: "target", lastModeId: "balanced" },
    }),
  ).rejects.toThrow();
  expect(readComposerPreferences("caller").lastModeId).toBeNull();
  expect(readComposerPreferences("target").lastModeId).toBeNull();
  expect(invalidations).toEqual([]);
});
