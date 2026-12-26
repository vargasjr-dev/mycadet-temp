import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { fetchMock } from "../__tests__/helpers/fetch-mock.js";
import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import { credentialKey } from "../security/credential-key.js";
import { TwilioVoiceProvider } from "./twilio-provider.js";

// The REAL secure-keys module pinned to a live memory backend, seeded under
// the same credential keys production reads.
const secureKeys = useMemorySecureKeyMap();
const TWILIO_AUTH_TOKEN = credentialKey("twilio", "auth_token");
const TWILIO_ACCOUNT_SID = credentialKey("twilio", "account_sid");
import { setConfig } from "../__tests__/helpers/set-config.js";

describe("TwilioVoiceProvider", () => {
  beforeEach(() => {
    secureKeys.set(TWILIO_AUTH_TOKEN, "test-auth-token-secret");
    secureKeys.set(TWILIO_ACCOUNT_SID, "AC_test_account");
    setConfig("twilio", { accountSid: "AC_test_account" });
  });

  describe("initiateCall", () => {
    test("sends repeated StatusCallbackEvent parameters", async () => {
      const provider = new TwilioVoiceProvider();
      const originalFetch = globalThis.fetch;
      let capturedBody = "";

      globalThis.fetch = fetchMock(
        async (
          _url: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> => {
          capturedBody = String(init?.body ?? "");
          return new Response(JSON.stringify({ sid: "CA_test_123" }), {
            status: 200,
          });
        },
      );

      try {
        const result = await provider.initiateCall({
          from: "+15550001111",
          to: "+15550002222",
          webhookUrl:
            "https://example.com/webhooks/twilio/voice?callSessionId=s1",
          statusCallbackUrl: "https://example.com/webhooks/twilio/status",
        });

        expect(result.callSid).toBe("CA_test_123");
        const params = new URLSearchParams(capturedBody);
        expect(params.getAll("StatusCallbackEvent")).toEqual([
          "initiated",
          "ringing",
          "answered",
          "completed",
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("checkCallerIdEligibility", () => {
    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
      originalFetch = globalThis.fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    test("returns eligible when number is found in IncomingPhoneNumbers", async () => {
      const provider = new TwilioVoiceProvider();

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response(
              JSON.stringify({
                incoming_phone_numbers: [
                  { sid: "PN_test", phone_number: "+15550001111" },
                ],
              }),
              { status: 200 },
            );
          }
          // Should not reach OutgoingCallerIds since IncomingPhoneNumbers matched
          return new Response(JSON.stringify({ outgoing_caller_ids: [] }), {
            status: 200,
          });
        },
      );

      const result = await provider.checkCallerIdEligibility("+15550001111");
      expect(result.eligible).toBe(true);
      expect(result.reason).toBeUndefined();
    });

    test("returns eligible when number is found in OutgoingCallerIds", async () => {
      const provider = new TwilioVoiceProvider();

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response(
              JSON.stringify({ incoming_phone_numbers: [] }),
              {
                status: 200,
              },
            );
          }
          if (urlStr.includes("/OutgoingCallerIds.json")) {
            return new Response(
              JSON.stringify({
                outgoing_caller_ids: [
                  { sid: "PNverified", phone_number: "+15550001111" },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response("Not found", { status: 404 });
        },
      );

      const result = await provider.checkCallerIdEligibility("+15550001111");
      expect(result.eligible).toBe(true);
      expect(result.reason).toBeUndefined();
    });

    test("returns ineligible when number is not found in either endpoint", async () => {
      const provider = new TwilioVoiceProvider();

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response(
              JSON.stringify({ incoming_phone_numbers: [] }),
              {
                status: 200,
              },
            );
          }
          if (urlStr.includes("/OutgoingCallerIds.json")) {
            return new Response(JSON.stringify({ outgoing_caller_ids: [] }), {
              status: 200,
            });
          }
          return new Response("Not found", { status: 404 });
        },
      );

      const result = await provider.checkCallerIdEligibility("+15559999999");
      expect(result.eligible).toBe(false);
      expect(result.reason).toContain("not owned by or verified");
      expect(result.reason).toContain("Twilio Console");
    });

    test("throws when both API calls return non-ok responses", async () => {
      const provider = new TwilioVoiceProvider();

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response("Internal Server Error", { status: 500 });
          }
          if (urlStr.includes("/OutgoingCallerIds.json")) {
            return new Response("Internal Server Error", { status: 500 });
          }
          return new Response("Not found", { status: 404 });
        },
      );

      await expect(
        provider.checkCallerIdEligibility("+15550001111"),
      ).rejects.toThrow("Unable to verify caller ID eligibility");
    });

    test("throws when only one API call fails but the other succeeds with no match", async () => {
      const provider = new TwilioVoiceProvider();

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response("Internal Server Error", { status: 500 });
          }
          if (urlStr.includes("/OutgoingCallerIds.json")) {
            return new Response(JSON.stringify({ outgoing_caller_ids: [] }), {
              status: 200,
            });
          }
          return new Response("Not found", { status: 404 });
        },
      );

      await expect(
        provider.checkCallerIdEligibility("+15550001111"),
      ).rejects.toThrow("Unable to verify caller ID eligibility");
    });

    test("passes correct phone number as query parameter", async () => {
      const provider = new TwilioVoiceProvider();
      const capturedUrls: string[] = [];

      globalThis.fetch = fetchMock(
        async (url: RequestInfo | URL): Promise<Response> => {
          capturedUrls.push(String(url));
          const urlStr = String(url);
          if (urlStr.includes("/IncomingPhoneNumbers.json")) {
            return new Response(
              JSON.stringify({ incoming_phone_numbers: [{ sid: "PN1" }] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ outgoing_caller_ids: [] }), {
            status: 200,
          });
        },
      );

      await provider.checkCallerIdEligibility("+15550001111");

      expect(capturedUrls[0]).toContain("PhoneNumber=%2B15550001111");
      expect(capturedUrls[0]).toContain("/IncomingPhoneNumbers.json");
    });
  });
});
