import { beforeEach } from "bun:test";

import { clearConnectionProviderCache } from "../../providers/connection-provider-cache.js";
import { type HttpRequestRecord, mockHttp } from "../requests-mock.js";
import { anthropicStream } from "./anthropic-stream.js";
import {
  clearProviderConnections,
  seedConnection,
} from "./provider-connections.js";
import { useMemorySecureKeys } from "./secure-keys.js";
import { setConfig } from "./set-config.js";
import { useWorkspaceDatabase } from "./workspace-database.js";

export function useAnthropicRequests(callSite: string) {
  useWorkspaceDatabase();
  const credential = "credential/anthropic/api_key";
  useMemorySecureKeys({ [credential]: "test" });
  beforeEach(() => {
    clearProviderConnections();
    clearConnectionProviderCache();
    setConfig("llm", {});
  });
  return (
    reply: (request: HttpRequestRecord) => Response | Record<string, unknown>[],
  ) => {
    seedConnection({
      name: "test-anthropic",
      provider: "anthropic",
      auth: { type: "api_key", credential },
    });
    setConfig("llm", {
      activeProfile: "primary",
      profiles: {
        primary: {
          source: "user",
          provider: "anthropic",
          provider_connection: "test-anthropic",
          model: "claude-sonnet-4-6",
        },
      },
      callSites: { [callSite]: { profile: "primary" } },
    });
    mockHttp().on("api.anthropic.com/v1/messages", (request) => {
      const result = reply(request);
      return result instanceof Response ? result : anthropicStream(result);
    });
  };
}
import { z } from "zod";
export const textRequest = z.object({
  system: z.array(z.object({ text: z.string() })).optional(),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z.array(
        z.looseObject({ type: z.literal("text"), text: z.string() }),
      ),
    }),
  ),
  tools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        input_schema: z.unknown(),
      }),
    )
    .optional(),
  tool_choice: z.unknown(),
});
export function rejectRequest(message = "provider failed") {
  return Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status: 400 },
  );
}
