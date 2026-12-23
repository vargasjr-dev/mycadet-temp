import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useCloudIdentity } from "../__tests__/helpers/cloud.js";
import { mockHttp } from "../__tests__/requests-mock.js";

const seedCloud = useCloudIdentity();

import { syncIdentityNameToPlatform } from "./sync-identity.js";

interface Patch {
  path: string;
  body: { name: string };
}

let patches: Patch[];

function capturePatches() {
  mockHttp().on({ method: "PATCH" }, ({ url, body }) => {
    patches.push({
      path: new URL(url).pathname,
      body: z.object({ name: z.string() }).passthrough().parse(body),
    });
    return new Response("{}");
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

// The module owns one queue, so names are unique per test to avoid dedup
// across tests. Queue semantics are covered by cloud-patch-queue.test.ts.
describe("syncIdentityNameToPlatform", () => {
  beforeEach(() => {
    patches = [];
    seedCloud();
    capturePatches();
  });

  test("PATCHes the name and dedups an unchanged name", async () => {
    syncIdentityNameToPlatform("Ada");
    await settle();
    syncIdentityNameToPlatform("Ada");
    await settle();

    expect(patches).toEqual([
      { path: "/v1/assistants/asst-1/", body: { name: "Ada" } },
    ]);
  });

  test("rapid changes collapse into one PATCH carrying the newest name", async () => {
    syncIdentityNameToPlatform("Bea");
    syncIdentityNameToPlatform("Cy");
    syncIdentityNameToPlatform("Dee");
    await settle();

    expect(patches.map((p) => p.body.name)).toEqual(["Dee"]);
  });

  test("empty names and a missing client are no-ops", async () => {
    syncIdentityNameToPlatform("");
    seedCloud(null);
    syncIdentityNameToPlatform("Eve");
    await settle();

    expect(patches).toHaveLength(0);
  });
});
