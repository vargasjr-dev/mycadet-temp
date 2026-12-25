import { beforeEach } from "bun:test";

import { clearProviderConnections } from "../../__tests__/helpers/provider-connections.js";
import { LLMSchema } from "../../config/schemas/llm.js";
import { clearConnectionProviderCache } from "../connection-provider-cache.js";
beforeEach(() => {
  clearProviderConnections();
  clearConnectionProviderCache();
});
import { describe, expect, test } from "bun:test";

import { useCloudIdentity } from "../../__tests__/helpers/cloud.js";
import { seedConnection } from "../../__tests__/helpers/provider-connections.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import { resolveTypesafeProvider } from "./ask.js";
useWorkspaceDatabase();
const cloud = useCloudIdentity();
function configure(provider: string, model: string, connection?: string) {
  if (provider === "cadet") {
    connection = "cadet";
    seedConnection({
      name: "cadet",
      provider: "cadet",
      auth: { type: "platform" },
    });
  }
  setConfig(
    "llm",
    LLMSchema.parse({
      activeProfile: "primary",
      profiles: {
        primary: {
          source: "user",
          provider,
          model,
          provider_connection: connection,
        },
      },
      callSites: { voiceEscalationJudge: { profile: "primary" } },
    }),
  );
}
describe("resolveTypesafeProvider", () => {
  test("a BYOK TypeSafe profile resolves", async () => {
    const credential = "credential/typesafe/api_key";
    const keys = cloud(null);
    keys[credential] = "test";
    seedConnection({
      name: "personal",
      provider: "typesafe",
      auth: { type: "api_key", credential },
    });
    configure("typesafe", "jev-latest", "personal");
    expect((await resolveTypesafeProvider("voiceEscalationJudge"))?.name).toBe(
      "typesafe",
    );
  });
  test("a managed Jev profile resolves through cadet", async () => {
    cloud();
    configure("cadet", "jev-latest");
    expect((await resolveTypesafeProvider("voiceEscalationJudge"))?.name).toBe(
      "typesafe",
    );
  });
  test("an unrelated managed model does not resolve as Jev", async () => {
    cloud();
    configure("cadet", "claude-sonnet-4-6");
    expect(await resolveTypesafeProvider("voiceEscalationJudge")).toBeNull();
  });
  test("an unconfigured call site returns null", async () => {
    cloud(null);
    setConfig("llm", {});
    expect(await resolveTypesafeProvider("voiceEscalationJudge")).toBeNull();
  });
});
