import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { isE164, normalizePhoneNumber } from "./lib.js";
import {
  installDaemonStub,
  isRecord,
  recorded,
  responses,
  uninstallDaemonStub,
} from "./stub-daemon.js";

beforeEach(installDaemonStub);

afterEach(uninstallDaemonStub);

describe("phone-calls lib", () => {
  describe("normalizePhoneNumber", () => {
    test("passes E.164 through and strips formatting", () => {
      expect(normalizePhoneNumber("+14155551234")).toBe("+14155551234");
      expect(normalizePhoneNumber(" +1 (415) 555-1234 ")).toBe("+14155551234");
    });

    test("prepends +1 to bare 10-digit numbers only", () => {
      expect(normalizePhoneNumber("4155551234")).toBe("+14155551234");
      expect(normalizePhoneNumber("011441649550123")).toBe("+011441649550123");
    });
  });

  describe("isE164", () => {
    test("accepts a leading + with 7-15 digits and refuses the rest", () => {
      expect(isE164("+14155551234")).toBe(true);
      expect(isE164("14155551234")).toBe(false);
      expect(isE164("+1")).toBe(false);
      expect(isE164("+14155551234567890")).toBe(false);
    });
  });

  describe("daemonFetch error paths", () => {
    test("extracts the server's error message from a JSON body", async () => {
      const { daemonFetch } = await import("./lib.js");
      responses.push({
        status: 403,
        body: { error: { message: "Calls feature is disabled" } },
      });

      const result = await daemonFetch("GET", "calls/call-1");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("Calls feature is disabled");
      }
      expect(recorded[0].headers["x-cadet-scope-profile"]).toBe(
        "daemon_calls_v1",
      );
    });

    test("falls back to the status code on a non-JSON body", async () => {
      const { daemonFetch } = await import("./lib.js");
      responses.length = 0;
      globalThis.fetch = Object.assign(
        async () => new Response("<html>bad</html>", { status: 502 }),
        { preconnect: () => {} },
      );

      const result = await daemonFetch("GET", "calls/call-1");

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("502");
      }
    });
  });

  describe("isRecord", () => {
    test("narrows objects and rejects everything else", () => {
      expect(isRecord({ a: 1 })).toBe(true);
      expect(isRecord(null)).toBe(false);
      expect(isRecord("x")).toBe(false);
    });
  });
});
