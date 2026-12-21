import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { captureSyncEvents } from "../../__tests__/helpers/capture-broadcasts.js";
import { ComposerPreferencesSchema } from "../../config/composer-preferences.js";

const preferences = new Map<
  string,
  ReturnType<typeof ComposerPreferencesSchema.parse>
>();
const invalidations: Array<{ tags: string[]; originClientId?: string }> = [];
captureSyncEvents((tags, originClientId) => {
  invalidations.push({ tags, originClientId });
});
mock.module("../../config/composer-preferences.js", () => ({
  readComposerPreferences: (id: string) =>
    preferences.get(id) ?? ComposerPreferencesSchema.parse({}),
  updateComposerPreferences: (id: string, patch: object) => {
    const value = ComposerPreferencesSchema.parse({
      ...preferences.get(id),
      ...patch,
    });
    preferences.set(id, value);
    return value;
  },
}));
const { ROUTES } = await import("./composer-settings-routes.js");
const get = ROUTES.find((route) => route.method === "GET")!;
const patch = ROUTES.find((route) => route.method === "PATCH")!;
beforeEach(() => {
  preferences.clear();
  invalidations.length = 0;
});
afterEach(() => {
  mock.restore();
});
test("uses the caller identity and emits value-free invalidation after saving", async () => {
  await patch.handler({
    headers: {
      "x-cadet-actor-principal-id": "user-1",
      "x-cadet-client-id": "client-1",
    },
    body: { lastAutonomy: "low" },
  });
  expect(preferences.get("user-1")?.lastAutonomy).toBe("low");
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
      headers: { "x-cadet-actor-principal-id": "user-1" },
      body: { principalId: "user-2", lastModeId: "balanced" },
    }),
  ).rejects.toThrow();
  expect(preferences.size).toBe(0);
  expect(invalidations).toEqual([]);
});
