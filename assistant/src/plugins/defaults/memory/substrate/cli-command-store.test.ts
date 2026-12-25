import { afterEach, beforeEach, describe, expect, test } from "bun:test";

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
import { CLI_COMMAND_HELP } from "../../../../cli/index.help.js";
import { clearEmbeddingBackendCache } from "../../../../persistence/embeddings/embedding-backend.js";
import { isCliCommandSlug } from "./capability-slugs.js";
import {
  _resetCliCommandStoreForTests,
  getCliCommandCapability,
  listCliCommandEntries,
  seedV2CliCommandEntries,
} from "./cli-command-store.js";
import { _resetMemoryV2QdrantForTests } from "./qdrant.js";
const names = CLI_COMMAND_HELP.map((h) => h.name).sort();
let failure: Error | null = null;
const points: Record<string, unknown>[] = [];
const writes: unknown[] = [];
useEmbeddingRequests({ failure: () => failure });
useMemoryCollection({
  upsert(_name, body) {
    points.push(...qdrantPointPayloads(body));
    return { status: "completed" };
  },
  scroll(_name, body) {
    const legacy = jsonObjectSchema.parse(body).filter;
    return {
      points: legacy
        ? [
            { id: 1, payload: { slug: "cli-commands/config" } },
            { id: 2, payload: { slug: "cli-commands/user-page" } },
          ]
        : [
            {
              id: 3,
              payload: { slug: "cli-commands/obsolete", kind: "cli-command" },
            },
            {
              id: 4,
              payload: { slug: "cli-commands/config", kind: "cli-command" },
            },
            { id: 5, payload: { slug: "skills/other", kind: "skill" } },
            { id: 6, payload: { slug: "cli-commands/user-page" } },
          ],
      next_page_offset: null,
    };
  },
  setPayload(_name, body) {
    writes.push(body);
    return { status: "completed" };
  },
  delete(_name, body) {
    writes.push(body);
    return { status: "completed" };
  },
});
beforeEach(() => {
  setConfig("memory", embeddingConfig);
  failure = null;
  points.length = 0;
  writes.length = 0;
});
afterEach(() => {
  _resetCliCommandStoreForTests();
  _resetMemoryV2QdrantForTests();
});
describe("seedV2CliCommandEntries", () => {
  test("upserts the declarative command set with the CLI kind", async () => {
    await seedV2CliCommandEntries({ throwOnError: true });
    expect(points.map((p) => p.slug).sort()).toEqual(
      names.map((n) => "cli-commands/" + n),
    );
    expect(points.every((p) => p.kind === "cli-command")).toBe(true);
  });
  test("backfills only known legacy commands once, then prunes only stale CLI points on every seed", async () => {
    await seedV2CliCommandEntries({ throwOnError: true });
    await seedV2CliCommandEntries({ throwOnError: true });
    expect(writes).toEqual([
      { payload: { kind: "cli-command" }, points: [1], wait: true },
      { points: [3], wait: true },
      { points: [3], wait: true },
    ]);
  });
  test("an overlapping refresh only publishes the newest generation", async () => {
    await Promise.all([seedV2CliCommandEntries(), seedV2CliCommandEntries()]);
    expect(points).toHaveLength(names.length);
    expect(listCliCommandEntries().map((e) => e.id)).toEqual(names);
  });
  test("resolves help by name and slug and returns sorted frozen entries", async () => {
    expect(getCliCommandCapability("attachment")).toBeNull();
    await seedV2CliCommandEntries();
    const entry = getCliCommandCapability("attachment");
    expect(entry).toEqual(getCliCommandCapability("cli-commands/attachment"));
    expect(entry?.description).toContain("Manage file attachments");
    expect(entry?.content).toContain('"assistant attachment"');
    expect(entry?.content).toContain("Manage file attachments");
    expect(getCliCommandCapability("unknown-command")).toBeNull();
    expect(getCliCommandCapability("cli-commands/unknown")).toBeNull();
    const snapshot = listCliCommandEntries();
    expect(snapshot.map((e) => e.id)).toEqual(names);
    expect(Object.isFrozen(snapshot[0])).toBe(true);
  });
  test("isCliCommandSlug recognises the prefix", () => {
    expect(isCliCommandSlug("cli-commands/attachment")).toBe(true);
    expect(isCliCommandSlug("skills/example")).toBe(false);
    expect(isCliCommandSlug("alice")).toBe(false);
  });

  for (const warm of [true, false]) {
    test(
      "keeps CLI help available without writing incomplete vectors on " +
        (warm ? "refresh" : "cold start"),
      async () => {
        if (warm) {
          await seedV2CliCommandEntries({ throwOnError: true });
        }
        const before = getCliCommandCapability("config");
        points.length = 0;
        writes.length = 0;
        clearEmbeddingBackendCache();
        failure = new Error("backend exploded");
        await expect(seedV2CliCommandEntries()).resolves.toBeUndefined();
        expect(points).toEqual([]);
        expect(writes).toEqual([]);
        expect(getCliCommandCapability("config")).not.toBeNull();
        if (warm) {
          expect(getCliCommandCapability("config")).toEqual(before);
        }
      },
    );
  }
  test("propagates embedding failures when requested", async () => {
    failure = new Error("backend exploded");
    await expect(
      seedV2CliCommandEntries({ throwOnError: true }),
    ).rejects.toThrow("backend exploded");
  });
});
