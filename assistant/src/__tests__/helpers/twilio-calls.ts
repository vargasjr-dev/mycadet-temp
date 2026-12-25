import { beforeEach } from "bun:test";

import { clearActiveCallLeases } from "../../calls/active-call-lease.js";
import { getDb } from "../../persistence/db-connection.js";
import { callSessions } from "../../persistence/schema/calls.js";
import { credentialKey } from "../../security/credential-key.js";
import { mockHttp } from "../requests-mock.js";
import { useMemorySecureKeys } from "./secure-keys.js";
import { setConfig } from "./set-config.js";
export function useTwilioCalls() {
  beforeEach(() => {
    useMemorySecureKeys({
      [credentialKey("twilio", "auth_token")]: "test_token",
      [credentialKey("deepgram", "api_key")]: "dg-key",
    });

    clearActiveCallLeases();
    getDb().delete(callSessions).run();
    setConfig("twilio", { accountSid: "AC_test", phoneNumber: "+15550001111" });
    setConfig("services", {
      stt: { provider: "deepgram" },
      tts: { provider: "deepgram" },
    });
    setConfig("ingress", {
      enabled: true,
      publicBaseUrl: "https://test.example.com",
    });
    mockHttp().on("/IncomingPhoneNumbers.json", () => ({
      incoming_phone_numbers: [{ phone_number: "+15550001111" }],
    }));
    mockHttp().on("/Calls.json", () => ({ sid: "CA_" + crypto.randomUUID() }));
  });
  return () => getDb().select().from(callSessions).all();
}
