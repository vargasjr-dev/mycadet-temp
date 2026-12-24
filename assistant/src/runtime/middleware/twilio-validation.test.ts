import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { credentialKey } from "../../security/credential-key.js";
const token = "test-auth-token";
function signature(publicUrl: string) {
  return createHmac("sha1", token)
    .update(publicUrl + "CallSidCA123")
    .digest("base64");
}
import { validateTwilioWebhook } from "./twilio-validation.js";

describe("Twilio validation middleware", () => {
  beforeEach(() => {
    useMemorySecureKeys({ [credentialKey("twilio", "auth_token")]: token });
    setConfig("ingress", { publicBaseUrl: "https://generic.example.com" });
  });

  test("validates signatures against configured public ingress", async () => {
    // Trailing slashes exercise the base-URL normalization path.
    setConfig("ingress", { publicBaseUrl: "https://twilio.example.com///" });
    const req = new Request(
      "http://127.0.0.1:7821/v1/calls/twilio/voice-webhook?callSessionId=session-123",
      {
        method: "POST",
        headers: {
          "x-twilio-signature": signature(
            "https://twilio.example.com/v1/calls/twilio/voice-webhook?callSessionId=session-123",
          ),
        },
        body: new URLSearchParams({ CallSid: "CA123" }),
      },
    );

    const result = await validateTwilioWebhook(req);

    expect(result).toEqual({ body: "CallSid=CA123" });
  });

  test("uses configured public ingress for status callbacks", async () => {
    const req = new Request("http://127.0.0.1:7821/v1/calls/twilio/status", {
      method: "POST",
      headers: {
        "x-twilio-signature": signature(
          "https://generic.example.com/v1/calls/twilio/status",
        ),
      },
      body: new URLSearchParams({ CallSid: "CA123" }),
    });

    expect(await validateTwilioWebhook(req)).toEqual({ body: "CallSid=CA123" });
  });
});
