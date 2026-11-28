/**
 * Pins the generated URL builders' scoped-path contract: a required path
 * param that is missing or empty must FAIL the build instead of silently
 * rewriting the dial.
 *
 * Why this matters: a collapsed substitution (empty `assistant_id`) turns
 * `/v1/assistants/{assistant_id}/config` into `/v1/assistants/config` —
 * a collection-level path no surface serves and none should (the only
 * unscoped dial is `GET /v1/assistant`, the resolution). The QA 404s on
 * dev were exactly this collapse. These tests live OUTSIDE the generated
 * trees so a regeneration can't silently drop the guard.
 */

import { describe, expect, test } from "bun:test";

import { buildUrl as daemonBuildUrl } from "@/generated/daemon/client/utils.gen";
import { buildUrl as gatewayBuildUrl } from "@/generated/gateway/client/utils.gen";

const SCOPED_TEMPLATE = "/v1/assistants/{assistant_id}/config";

for (const [name, buildUrl] of [
  ["daemon", daemonBuildUrl],
  ["gateway", gatewayBuildUrl],
] as const) {
  describe(`generated ${name} buildUrl`, () => {
    test("interpolates a real assistant id into the scoped path", () => {
      const url = buildUrl({
        baseUrl: "https://dev.mycadet.ai",
        path: { assistant_id: "42" },
        url: SCOPED_TEMPLATE,
      });
      expect(url).toBe("https://dev.mycadet.ai/v1/assistants/42/config");
    });

    test("refuses an empty assistant id", () => {
      expect(() =>
        buildUrl({
          baseUrl: "https://dev.mycadet.ai",
          path: { assistant_id: "" },
          url: SCOPED_TEMPLATE,
        }),
      ).toThrow(/missing or empty/);
    });

    test("refuses a missing assistant id", () => {
      expect(() =>
        buildUrl({
          baseUrl: "https://dev.mycadet.ai",
          path: {},
          url: SCOPED_TEMPLATE,
        }),
      ).toThrow(/missing or empty/);
    });
  });
}
