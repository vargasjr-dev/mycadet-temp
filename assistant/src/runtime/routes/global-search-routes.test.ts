/**
 * Unit tests for the global-search contacts ordering source.
 *
 * Recency ordering for contacts surfaces `contacts.updatedAt`, never the
 * channel-derived `lastInteraction` column. Daemon-native contact search
 * carries no gateway-relayed ContactRead, so `updatedAt` is the deterministic
 * ordering key.
 *
 * Also covers the search-query parser: `is:archived` and its synonyms in the
 * `q` string flip the conversation arm to `includeArchived: true`, and the
 * filter token is stripped from the term before any backend is called.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import { getDb } from "../../persistence/db-connection.js";
import { contacts } from "../../persistence/schema/contacts.js";
import { conversations } from "../../persistence/schema/conversations.js";
import { ROUTES } from "./global-search-routes.js";
useWorkspaceDatabase();
const handler = ROUTES.find((r) => r.operationId === "search_global")!.handler;
beforeEach(() => {
  const db = getDb();
  db.delete(contacts).run();
  db.delete(conversations).run();
  db.insert(contacts)
    .values([
      { id: "ct_b", displayName: "Alex", createdAt: 1, updatedAt: 200 },
      { id: "ct_c", displayName: "Alexandra", createdAt: 1, updatedAt: 100 },
      { id: "ct_a", displayName: "Alice", createdAt: 1, updatedAt: 300 },
    ])
    .run();
  db.insert(conversations)
    .values([
      { id: "live", title: "shema", createdAt: 1, updatedAt: 3 },
      {
        id: "archive",
        title: "shema flux capacitor",
        createdAt: 1,
        updatedAt: 2,
        archivedAt: 5,
      },
      { id: "unrelated", title: "different", createdAt: 1, updatedAt: 1 },
    ])
    .run();
});
async function search(q: string) {
  return z
    .object({
      query: z.string(),
      results: z.object({
        conversations: z.array(z.object({ id: z.string() })),
      }),
    })
    .parse(await handler({ queryParams: { q, categories: "conversations" } }));
}
describe("contact recency", () => {
  test("returns the update time and orders matching contacts newest first", async () => {
    const result = z
      .object({
        results: z.object({
          contacts: z.array(
            z.object({ id: z.string(), lastInteraction: z.number() }),
          ),
        }),
      })
      .parse(
        await handler({ queryParams: { q: "al", categories: "contacts" } }),
      );
    expect(result.results.contacts).toEqual([
      { id: "ct_a", lastInteraction: 300 },
      { id: "ct_b", lastInteraction: 200 },
      { id: "ct_c", lastInteraction: 100 },
    ]);
  });
});
describe("global-search q parser", () => {
  test.each([
    "shema",
    "is:unarchived shema",
    "archive:no shema",
    "archive:FALSE shema",
  ])("%s only finds active matches", async (q) => {
    const result = await search(q);
    expect(result.query).toBe("shema");
    expect(result.results.conversations).toEqual([{ id: "live" }]);
  });
  test.each([
    "is:archived shema",
    "shema is:archived",
    "ARCHIVE:YES shema",
    "archive:true shema",
  ])("%s includes archived matches", async (q) => {
    const result = await search(q);
    expect(result.query).toBe("shema");
    expect(result.results.conversations.map((c) => c.id).sort()).toEqual([
      "archive",
      "live",
    ]);
  });
  test("searches archived titles with the cleaned multi-word term", async () => {
    expect(
      (await search("is:archived flux capacitor")).results.conversations,
    ).toEqual([{ id: "archive" }]);
  });
  test.each([
    ["is:archived", ""],
    ["is:starred shema", "is:starred shema"],
    ["is:archived is:open shema", "is:open shema"],
  ])("strips only supported filters from %s", async (q, term) => {
    expect((await search(q)).query).toBe(term);
  });
  test("returns the lexical tokens of the cleaned term", async () => {
    // Clients highlight matches with these tokens, so they must come from
    // the same tokenizer the sparse index uses (non-alphanumeric splits),
    // with filter tokens already stripped.
    const result = z
      .looseObject({ query: z.string(), queryTokens: z.array(z.string()) })
      .parse(
        await handler({
          queryParams: {
            q: "is:archived alpha,beta",
            categories: "conversations",
          },
        }),
      );

    expect(result.query).toBe("alpha,beta");
    expect(result.queryTokens).toEqual(["alpha", "beta"]);
  });
});
