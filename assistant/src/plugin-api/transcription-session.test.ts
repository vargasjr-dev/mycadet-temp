import { beforeEach, describe, expect, test } from "bun:test";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { credentialKey } from "../security/credential-key.js";
import { openTranscriptionSession } from "./transcription-session.js";

describe("openTranscriptionSession", () => {
  beforeEach(() => {
    setConfig("services", { stt: { provider: "deepgram" } });
  });
  test("opens the configured Deepgram streaming session", async () => {
    useMemorySecureKeys({ [credentialKey("deepgram", "api_key")]: "test-key" });
    expect(await openTranscriptionSession()).toMatchObject({
      providerId: "deepgram",
      boundaryId: "daemon-streaming",
    });
  });
  test("returns null without credentials", async () => {
    useMemorySecureKeys();
    expect(await openTranscriptionSession()).toBeNull();
  });
});
