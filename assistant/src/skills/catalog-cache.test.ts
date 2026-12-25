import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { mockHttp } from "../__tests__/requests-mock.js";
import {
  getCachedCatalogSync,
  getCatalog,
  invalidateCatalogCache,
} from "./catalog-cache.js";
import { getRepoSkillsDir, readLocalCatalog } from "./catalog-install.js";
const bundled = getRepoSkillsDir();
const local = bundled ? readLocalCatalog(bundled) : [];
const remote = {
  id: "test-remote-only",
  name: "Remote only",
  description: "Fetch me",
};
const path = "/v1/skills/";
const calls = () =>
  mockHttp()
    .calls()
    .filter((c) => c.url.endsWith(path));
const now = Date.now;
let offline = false;
let revision = 1;
beforeEach(() => {
  offline = false;
  revision = 1;
  mockHttp().on(path, () =>
    offline
      ? new Response(null, { status: 503 })
      : Response.json({
          skills: [
            { ...remote, description: "Version " + revision },
            ...(local.length
              ? [{ ...local[0], description: "remote override" }]
              : []),
          ],
        }),
  );
});
afterEach(() => {
  Date.now = now;
  invalidateCatalogCache();
});
function advance(minutes: number) {
  const time = Date.now() + minutes * 60_000;
  Date.now = () => time;
}
describe("catalog cache", () => {
  test("keeps local entries ahead of new remote skills and ignores duplicate ids", async () => {
    const catalog = await getCatalog();
    expect(catalog.slice(0, local.length)).toEqual(local);
    expect(catalog).toHaveLength(local.length + 1);
    expect(catalog.at(-1)).toMatchObject({
      ...remote,
      description: "Version 1",
    });
    expect(getCachedCatalogSync()).toEqual(catalog);
  });
  test("serves a cached value within five minutes then fetches the new revision", async () => {
    const first = await getCatalog();
    revision++;
    advance(4);
    expect(await getCatalog()).toEqual(first);
    expect(calls()).toHaveLength(1);
    advance(2);
    expect((await getCatalog()).at(-1)?.description).toBe("Version 2");
    expect(calls()).toHaveLength(2);
  });
  test("invalidation forces a fresh fetch", async () => {
    await getCatalog();
    invalidateCatalogCache();
    expect(getCachedCatalogSync()).toEqual([]);
    revision++;
    expect((await getCatalog()).at(-1)?.description).toBe("Version 2");
    expect(calls()).toHaveLength(2);
  });
  test("without a cached response an outage leaves just the bundled catalog", async () => {
    offline = true;
    expect(await getCatalog()).toEqual(local);
    expect(calls()).toHaveLength(1);
  });
  test("a failed refresh keeps the merged catalog and resets its TTL before retrying", async () => {
    const first = await getCatalog();
    advance(6);
    offline = true;
    expect(await getCatalog()).toEqual(first);
    expect(calls()).toHaveLength(2);
    advance(4);
    offline = false;
    revision++;
    expect(await getCatalog()).toEqual(first);
    expect(calls()).toHaveLength(2);
    advance(2);
    expect((await getCatalog()).at(-1)?.description).toBe("Version 2");
    expect(calls()).toHaveLength(3);
  });
});
