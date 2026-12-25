import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import {
  embeddingConfig,
  useEmbeddingRequests,
} from "../../../../__tests__/helpers/embedding-requests.js";
import { jsonObjectSchema } from "../../../../__tests__/helpers/json-object-schema.js";
import {
  qdrantPointPayloads,
  useMemoryCollection,
} from "../../../../__tests__/helpers/qdrant-requests.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../../../__tests__/requests-mock.js";
import { loadSkillCatalog } from "../../../../config/skills.js";
import { clearEmbeddingBackendCache } from "../../../../persistence/embeddings/embedding-backend.js";
import { invalidateCatalogCache } from "../../../../skills/catalog-cache.js";
import { getRepoSkillsDir } from "../../../../skills/catalog-install.js";
import { getWorkspaceSkillsDir } from "../../../../util/layout.js";
import { _resetMemoryV2QdrantForTests } from "./qdrant.js";
import {
  _resetSkillStoreForTests,
  getSkillCapability,
  listSkillEntries,
  seedV2SkillEntries,
} from "./skill-store.js";

const skillsDir = getWorkspaceSkillsDir();
const catalog = getRepoSkillsDir();
const remote = {
  id: "remote-example",
  name: "Remote Example",
  description: "A remote example",
};
let failure: Error | null = null;
let offline = false;
let failBackfill = false;
const points: Record<string, unknown>[] = [];
const changes: unknown[] = [];
const seed = () => seedV2SkillEntries({ throwOnError: true });
function install(id = "local-example", name = "Local Example") {
  const directory = join(skillsDir, id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    join(directory, "SKILL.md"),
    [
      "---",
      'name: "' + name + '"',
      "description: Finds local articles",
      "metadata:",
      "  cadet:",
      "    activation-hints:",
      "      - looking for articles",
      "    avoid-when:",
      "      - already read",
      "---",
      "Find articles.",
    ].join("\n"),
  );
}
function baseEntries() {
  return Object.fromEntries(
    loadSkillCatalog()
      .filter((s) => s.source !== "workspace")
      .map((s) => [s.id, { enabled: false }]),
  );
}
function disable(id: string) {
  setConfig("skills", {
    allowBundled: [],
    entries: { ...baseEntries(), [id]: { enabled: false } },
  });
}
useEmbeddingRequests({ failure: () => failure });
useMemoryCollection({
  upsert(_name, body) {
    points.push(...qdrantPointPayloads(body));
    return { status: "completed" };
  },
  scroll(_name, body) {
    const legacy = jsonObjectSchema.parse(body).filter;
    const rows = legacy
      ? ["local-example", "remote-example", "user-note"]
      : ["local-example", "remote-example", "removed"];
    return {
      points: [
        ...rows.map((slug, index) => ({
          id: index + 1,
          payload: {
            slug: "skills/" + slug,
            ...(legacy ? {} : { kind: "skill" }),
          },
        })),
        { id: 4, payload: { slug: "skills/user-note" } },
        { id: 5, payload: { slug: "cli-commands/help", kind: "cli-command" } },
      ],
      next_page_offset: null,
    };
  },
  setPayload(_name, body) {
    changes.push(body);
    if (failBackfill) {
      throw new Error("legacy update failed");
    }
    return { status: "completed" };
  },
  delete(_name, body) {
    changes.push(body);
    return { status: "completed" };
  },
});
let restore: (() => void) | undefined;
beforeEach(() => {
  // Simulate an installation without a bundled catalog so an outage really
  // leaves the remote catalog unavailable.
  const exists = fs.existsSync;
  const probe = spyOn(fs, "existsSync").mockImplementation((path) =>
    catalog && path === join(catalog, "catalog.json") ? false : exists(path),
  );
  restore = () => probe.mockRestore();
  setConfig("skills", { allowBundled: [], entries: baseEntries() });
  setConfig("memory", embeddingConfig);
  invalidateCatalogCache();
  failure = null;
  offline = false;
  failBackfill = false;
  points.length = 0;
  changes.length = 0;
  mockHttp().on("/v1/skills/", () =>
    offline ? new Response("offline", { status: 503 }) : { skills: [remote] },
  );
});
afterEach(() => {
  restore?.();
  invalidateCatalogCache();
  _resetMemoryV2QdrantForTests();
  _resetSkillStoreForTests();
  for (const id of [
    "SKILLS.md",
    "local-example",
    "remote-example",
    "new-example",
  ]) {
    fs.rmSync(join(skillsDir, id), { recursive: true, force: true });
  }
});
const slugs = () => points.map((p) => p.slug).sort();
test("indexes installed skills omitted from a stale index alongside remote skills", async () => {
  install();
  fs.writeFileSync(join(skillsDir, "SKILLS.md"), "- stale-only");
  await seed();
  expect(slugs()).toEqual(["skills/local-example", "skills/remote-example"]);
  expect(points.every((p) => p.kind === "skill")).toBe(true);
  const content = getSkillCapability("local-example")?.content;
  expect(content).toContain("Local Example");
  expect(content).toContain("looking for articles");
  expect(content).toContain("already read");
  expect(getSkillCapability("remote-example")?.content).toContain(
    "Remote Example",
  );
});
test("an installed copy takes precedence and disabling it suppresses the remote copy too", async () => {
  install(remote.id);
  await seed();
  expect(getSkillCapability(remote.id)?.content).toContain("Local Example");
  disable(remote.id);
  points.length = 0;
  changes.length = 0;
  await seed();
  expect(slugs()).toEqual([]);
  expect(listSkillEntries()).toEqual([]);
  expect(changes).toEqual([{ points: [1, 2, 3], wait: true }]);
});
test("backfills only known skill ids once and prunes only inactive skill points every time", async () => {
  install();
  disable("local-example");
  await seed();
  await seed();
  expect(changes).toEqual([
    { payload: { kind: "skill" }, points: [1, 2], wait: true },
    { points: [1, 3], wait: true },
    { points: [1, 3], wait: true },
  ]);
});
test("backfill failure does not prevent pruning or reject a successful seed", async () => {
  failBackfill = true;
  await seed();
  expect(changes.at(-1)).toEqual({ points: [1, 3], wait: true });
});
test("catalog outage preserves remote points but respects a local disable", async () => {
  install();
  await seed();
  disable("local-example");
  invalidateCatalogCache();
  offline = true;
  changes.length = 0;
  await seed();
  expect(getSkillCapability("local-example")).toBeNull();
  expect(changes).toEqual([]);
});
test("an empty offline workspace does not prune", async () => {
  offline = true;
  await seed();
  expect(listSkillEntries()).toEqual([]);
  expect(changes).toEqual([]);
});
for (const warm of [true, false]) {
  test(
    "keeps the skill cache available without pruning on embedding failure, warm = " +
      warm,
    async () => {
      install();
      if (warm) {
        await seed();
      }
      clearEmbeddingBackendCache();
      points.length = 0;
      changes.length = 0;
      failure = new Error("embedding offline");
      await seedV2SkillEntries();
      expect(getSkillCapability("local-example")).not.toBeNull();
      expect(changes).toEqual([]);
      expect(points).toEqual([]);
      await expect(seed()).rejects.toThrow("embedding offline");
      expect(getSkillCapability("local-example")).not.toBeNull();
    },
  );
}
test("skips stale in-flight results when a new refresh arrives", async () => {
  install();
  const first = seed();
  disable("local-example");
  install("new-example");
  await Promise.all([first, seed()]);
  expect(slugs()).toEqual(["skills/new-example", "skills/remote-example"]);
  expect(getSkillCapability("local-example")).toBeNull();
});
test("drains refreshes queued from waiter continuations", async () => {
  install();
  await seed()
    .then(() => {
      install("new-example");
      return seed();
    })
    .then(() => {
      disable("local-example");
      return seed();
    });
  expect(listSkillEntries().map((x) => x.id)).toEqual([
    "new-example",
    "remote-example",
  ]);
  expect(slugs().filter((s) => s === "skills/remote-example")).toHaveLength(3);
});
test("lookup by slug and id returns immutable entries and independent sorted lists", async () => {
  expect(listSkillEntries()).toEqual([]);
  expect(getSkillCapability("local-example")).toBeNull();
  install();
  await seed();
  const entries = listSkillEntries();
  expect(entries.map((e) => e.id)).toEqual(["local-example", "remote-example"]);
  expect(getSkillCapability("unknown")).toBeNull();
  expect(getSkillCapability("skills/local-example")).toEqual(entries[0]);
  expect(Object.isFrozen(getSkillCapability("local-example"))).toBe(true);
  expect(Object.isFrozen(entries[0])).toBe(true);
  entries.pop();
  expect(listSkillEntries()).toHaveLength(2);
});
