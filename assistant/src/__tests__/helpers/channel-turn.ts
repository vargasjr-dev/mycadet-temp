import assert from "node:assert/strict";
import { afterEach } from "bun:test";

import { eq } from "drizzle-orm";

import { findConversation } from "../../daemon/conversation-registry.js";
import { clearAllActiveConversations } from "../../daemon/conversation-store.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import type { TrustContext } from "../../daemon/trust-context-types.js";
import { getDb } from "../../persistence/db-connection.js";
import { channelInboundEvents } from "../../persistence/schema/conversations.js";
import {
  connectionProviders,
  getConnectionProviderCacheKey,
} from "../../providers/connection-provider-cache.js";
import type { Message, Provider } from "../../providers/types.js";
import { register } from "../../runtime/pending-interactions.js";
import { withChannelTurnAdmission } from "../../runtime/routes/inbound-stages/channel-turn-admission.js";
import { getObjectProperty } from "../../util/object.js";
import { mockHttp } from "../requests-mock.js";
import { textResponse } from "./mock-provider.js";
import { seedConnection } from "./provider-connections.js";
import { setConfig } from "./set-config.js";
import { waitFor } from "./wait-for.js";

export function approvalPrompt() {
  return mockHttp()
    .calls("POST")
    .find(({ body }) => getObjectProperty(body, "reply_markup"))?.body;
}

let activeKey: string | undefined;
afterEach(() => {
  if (!activeKey) {
    return;
  }
  connectionProviders.delete(activeKey);
  activeKey = undefined;
  clearAllActiveConversations();
  resetReadinessForTest();
});

export function prepareChannelTurn(pendingRequestId?: string) {
  mockHttp().on("gateway.test", { ok: true });

  finishMigrations();
  clearAllActiveConversations();
  const model = "claude-sonnet-4-6";
  const connection = {
    name: "channel-test",
    provider: "anthropic",
    auth: { type: "none" },
  };
  const profile = {
    provider: "anthropic",
    provider_connection: connection.name,
    model,
  };
  setConfig("llm", {
    activeProfile: "turn",
    profiles: { turn: profile },
    callSites: { mainAgent: profile },
  });
  setConfig("memory", { enabled: false, v2: { enabled: false } });
  seedConnection(connection);
  const turns = new Map<
    string,
    {
      ctx: TrustContext | undefined;
      isInteractive: boolean;
      messages: Message[];
    }
  >();
  const provider: Provider = {
    name: connection.provider,
    async sendMessage(messages, options) {
      const id = options?.config?.conversationId;
      if (id) {
        const conversation = findConversation(id);
        if (conversation?.isProcessing() && !turns.has(id)) {
          turns.set(id, {
            ctx: conversation.getTurnOrRestingTrust(),
            isInteractive: !conversation.hasNoClient,
            messages: structuredClone(messages),
          });
          if (pendingRequestId) {
            register(pendingRequestId, {
              conversationId: id,
              kind: "confirmation",
              confirmationDetails: {
                toolName: "host_bash",
                input: { command: "ls -la" },
                riskLevel: "medium",
                allowlistOptions: [],
                scopeOptions: [],
              },
            });
            if (!conversation.hasNoClient) {
              await waitFor(() => !!approvalPrompt(), { timeoutMs: 3000 });
            }
          }
        }
      }
      return textResponse("ok");
    },
  };
  activeKey = getConnectionProviderCacheKey(
    connection,
    model,
    connection.provider,
  );
  connectionProviders.set(activeKey, {
    provider,
    expiresAt: Date.now() + 60000,
  });
  return async function readTurn(eventId: unknown) {
    assert(typeof eventId === "string");
    const event = () =>
      getDb()
        .select()
        .from(channelInboundEvents)
        .where(eq(channelInboundEvents.id, eventId))
        .get();
    const conversationId = event()?.conversationId;
    assert(conversationId);
    await withChannelTurnAdmission(conversationId, async () => {});
    const turn = turns.get(conversationId);
    assert(
      turn,
      "No channel turn reached the provider: " + event()?.lastProcessingError,
    );
    return { ...turn, conversationId };
  };
}
