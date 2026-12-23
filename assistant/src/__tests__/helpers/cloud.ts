import { afterEach } from "bun:test";

import { setCloudAssistantId } from "../../config/env.js";
import { credentialKey } from "../../security/credential-key.js";
import { useMemorySecureKeys } from "./secure-keys.js";
import { setConfig } from "./set-config.js";

export function useCloudIdentity() {
  afterEach(() => setCloudAssistantId(undefined));
  return (
    assistantId: string | null = "asst-1",
    baseUrl = "https://platform.a",
    key = "test-key",
  ) => {
    setConfig("cloud", { baseUrl });
    setCloudAssistantId(assistantId ?? undefined);
    return useMemorySecureKeys(
      assistantId === null
        ? {}
        : { [credentialKey("cadet", "assistant_api_key")]: key },
    );
  };
}
