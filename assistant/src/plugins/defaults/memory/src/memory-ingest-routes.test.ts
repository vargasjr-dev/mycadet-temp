import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { seedConceptPage } from "../../../../__tests__/helpers/concept-pages.js";
import { AssistantConfigSchema } from "../../../../config/schema.js";
import { RouteError } from "../../../../runtime/routes/errors.js";
import { getWorkspaceDir } from "../../../../util/layout.js";
import {
  getConsolidationLockPath,
  releaseLock,
  tryAcquireLock,
} from "../substrate/consolidation-lock.js";
const memoryDir = join(getWorkspaceDir(), "memory");
const alice = join(memoryDir, "concepts", "alice.md");
const { handleMemoryIngest, ROUTES } =
  await import("./memory-ingest-routes.js");

const CONCEPT_PAGE_CONFIG = AssistantConfigSchema.parse({
  memory: { enabled: true, v3: { live: true } },
});

const V1_CONFIG = AssistantConfigSchema.parse({
  memory: { enabled: true, v2: { enabled: false }, v3: { live: false } },
});

const PAGE = { slug: "alice", content: "---\nedges: []\n---\nBody.\n" };

afterEach(() => rmSync(alice, { force: true }));

async function expectRouteError(
  promise: Promise<unknown>,
  code: string,
  statusCode: number,
): Promise<RouteError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof RouteError, "Expected RouteError");
  const routeError = caught;
  expect(routeError.code).toBe(code);
  expect(routeError.statusCode).toBe(statusCode);
  return routeError;
}

describe("handleMemoryIngest", () => {
  test("rejects a body without pages as BadRequest", async () => {
    await expectRouteError(
      handleMemoryIngest({}, CONCEPT_PAGE_CONFIG),
      "BAD_REQUEST",
      400,
    );
    expect(existsSync(alice)).toBe(false);
  });

  test("rejects an empty pages array as BadRequest", async () => {
    await expectRouteError(
      handleMemoryIngest({ pages: [] }, CONCEPT_PAGE_CONFIG),
      "BAD_REQUEST",
      400,
    );
    expect(existsSync(alice)).toBe(false);
  });

  test("rejects the request when concept-page memory is not active", async () => {
    const err = await expectRouteError(
      handleMemoryIngest({ pages: [PAGE] }, V1_CONFIG),
      "BAD_REQUEST",
      400,
    );
    expect(err.message).toContain("Concept-page memory is not active");
    expect(existsSync(alice)).toBe(false);
  });

  test("maps a held consolidation lock to Conflict carrying the holder", async () => {
    const lock = getConsolidationLockPath(memoryDir);
    expect(tryAcquireLock(lock, "test-consolidation")).toBeNull();
    try {
      const err = await expectRouteError(
        handleMemoryIngest({ pages: [PAGE] }, CONCEPT_PAGE_CONFIG),
        "CONFLICT",
        409,
      );
      expect(err.message).toContain("test-consolidation");
    } finally {
      releaseLock(lock);
    }
  });

  test("passes the ingest summary through and forwards dryRun/overwrite", async () => {
    seedConceptPage("alice", "original");
    const pages = [
      PAGE,
      { slug: "bob", content: "Body." },
      { slug: "../bad", content: "invalid" },
    ];
    const dryRun = await handleMemoryIngest(
      { pages, dryRun: true },
      CONCEPT_PAGE_CONFIG,
    );
    expect(dryRun).toMatchObject({
      dryRun: true,
      written: 1,
      skipped: 1,
      invalid: 1,
    });
    const overwrite = await handleMemoryIngest(
      { pages, dryRun: true, overwrite: true },
      CONCEPT_PAGE_CONFIG,
    );
    expect(overwrite).toMatchObject({
      dryRun: true,
      written: 2,
      skipped: 0,
      invalid: 1,
    });
    expect(existsSync(join(memoryDir, "concepts", "bob.md"))).toBe(false);
  });
});

describe("ROUTES", () => {
  test("registers memory_ingest as a tagged settings.write POST", () => {
    expect(ROUTES).toHaveLength(1);
    const route = ROUTES[0];
    expect(route?.operationId).toBe("memory_ingest");
    expect(route?.method).toBe("POST");
    expect(route?.endpoint).toBe("memory/ingest");
    expect(route?.tags).toEqual(["memory"]);
    expect(route?.policy?.requiredScopes).toEqual(["settings.write"]);
  });
});
