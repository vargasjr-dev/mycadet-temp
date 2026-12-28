import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "bun:test";

import type {
  ContentBlock,
  ImageContent,
  Message,
  ModelProfileInfo,
  PostCompactContext,
  PostToolUseContext,
  ToolResultContent,
  UserPromptSubmitContext,
} from "@mycadet/plugin-api";
import { z } from "zod";

import { jsonObjectSchema } from "../../../../__tests__/helpers/json-object-schema.js";
import {
  clearProviderConnections,
  seedConnection,
} from "../../../../__tests__/helpers/provider-connections.js";
import { useMemorySecureKeys } from "../../../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { useWorkspaceDatabase } from "../../../../__tests__/helpers/workspace-database.js";
import { DEFAULT_PROFILE_KEYS } from "../../../../config/default-profile-names.js";
import { getConfig } from "../../../../config/loader.js";
import { getDb } from "../../../../persistence/db-connection.js";
import {
  conversations,
  messages,
} from "../../../../persistence/schema/conversations.js";
import {
  connectionProviders,
  getConnectionProviderCacheKey,
} from "../../../../providers/connection-provider-cache.js";
import { initializeProviders } from "../../../../providers/registry.js";
import { credentialKey } from "../../../../security/credential-key.js";
import {
  closeCaptionStore,
  initCaptionStore,
  resetCaptionCacheForTests,
} from "../src/caption-cache.js";

export const sendMessageResponse = {
  content: [{ type: "text", text: "A red chart showing Q3 revenue." }],
};
const defaultProvider = {
  name: "mock-vision-provider",
  async sendMessage() {
    return sendMessageResponse;
  },
};

interface VisionFixture {
  visionProfiles: Set<string>;

  profiles: ModelProfileInfo[];
  provider: {
    name: string;
    sendMessage: (
      messages: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
  } | null;
}

function defaults(): VisionFixture {
  return {
    visionProfiles: new Set(["vision-profile"]),

    profiles: [
      profile("text-only", { label: "Text Only", isActive: true }),
      profile("vision-profile", { label: "Vision" }),
    ],
    provider: defaultProvider,
  };
}
function configure(fixture: VisionFixture) {
  const model = "claude-sonnet-4-6";
  const connection = {
    name: "vision-test",
    provider: "anthropic",
    auth: { type: "none" },
  };
  setConfig("llm", {});
  Object.assign(getConfig().llm, {
    // The built-in Fast profile follows the default provider. Keep it text-only.
    default: { provider: "minimax" },
    profiles: {
      ...Object.fromEntries(
        DEFAULT_PROFILE_KEYS.map((k) => [k, { status: "disabled" }]),
      ),
      ...Object.fromEntries(
        fixture.profiles.map((p) => {
          const enabled = fixture.visionProfiles.has(p.key);
          return [
            p.key,
            {
              provider: "anthropic",
              provider_connection: "vision-test",
              model,
              label: p.label,
              status: p.isDisabled ? "disabled" : undefined,
              inputModalities: { image: { enabled, supported: enabled } },
            },
          ];
        }),
      ),
    },
    activeProfile: fixture.profiles.find((p) => p.isActive)?.key,
    profileOrder: fixture.profiles.map((p) => p.key),
  });
  clearProviderConnections();
  connectionProviders.clear();
  const adapter = fixture.provider;
  if (adapter) {
    seedConnection(connection);
    connectionProviders.set(
      getConnectionProviderCacheKey(connection, model, "anthropic"),
      {
        expiresAt: Date.now() + 60000,
        provider: {
          name: "anthropic",
          async sendMessage(messages, options) {
            const result = await adapter.sendMessage(messages, options);
            const { content } = z
              .object({
                content: z.array(
                  z.object({ type: z.literal("text"), text: z.string() }),
                ),
              })
              .parse(result);
            return {
              content,
              model,
              usage: { inputTokens: 1, outputTokens: 1 },
              stopReason: "end_turn",
            };
          },
        },
      },
    );
  }
}

export function useVisionFixture() {
  useWorkspaceDatabase();
  useMemorySecureKeys({
    [credentialKey("anthropic", "api_key")]: "sk-ant-test",
  });
  let fixture = defaults();

  beforeEach(async () => {
    await initializeProviders();
    getDb().delete(messages).run();
    getDb()
      .insert(conversations)
      .values({ id: "c1", createdAt: 0, updatedAt: 0 })
      .onConflictDoNothing()
      .run();
    fixture = defaults();
    configure(fixture);
    resetCaptionCacheForTests();
  });

  // Back the caption cache's durable layer with a per-file temp store, the way
  // the plugin's `init` hook opens it in production.
  const STORAGE_DIR = mkdtempSync(join(tmpdir(), "image-fallback-test-"));
  initCaptionStore(STORAGE_DIR);

  afterAll(() => {
    closeCaptionStore();
    rmSync(STORAGE_DIR, { recursive: true, force: true });
  });
  return {
    configure(changes: Partial<VisionFixture>) {
      Object.assign(fixture, changes);
      configure(fixture);
    },
    removeConversation() {
      getDb().delete(conversations).run();
    },
    get persistedCards() {
      return getDb()
        .select()
        .from(messages)
        .all()
        .map((row) => ({
          conversationId: row.conversationId,
          text: z
            .array(
              z.object({ type: z.literal("system_card"), text: z.string() }),
            )
            .parse(JSON.parse(row.content))[0].text,
          metadata: jsonObjectSchema.parse(JSON.parse(row.metadata ?? "{}")),
        }));
    },
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

export const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  warnOnce() {},
};

export function profile(
  key: string,
  overrides: Partial<ModelProfileInfo> = {},
): ModelProfileInfo {
  return {
    key,
    label: key,
    description: null,
    isActive: false,
    isDisabled: false,
    isMix: false,
    ...overrides,
  };
}

export function imageBlock(data = "base64data"): ImageContent {
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  };
}

export function imageMsg(data = "base64data"): Message {
  return { role: "user", content: [imageBlock(data)] };
}

export function textMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

/**
 * A user-prompt-submit context whose `originalMessages` tail is the submitted
 * message, the way the agent loop snapshots the history before the hook chain
 * runs. Pass `originalMessages` explicitly to model a history the turn did not
 * submit anything into.
 */
export function makeCtx(
  overrides: Partial<UserPromptSubmitContext> = {},
): UserPromptSubmitContext {
  const latestMessages = overrides.latestMessages ?? [];
  return {
    conversationId: "c1",
    userMessageId: "m1",
    requestId: "r1",
    modelProfileKey: "text-only",
    isNonInteractive: false,
    prompt: "What is in this image?",
    latestMessages,
    originalMessages: Object.freeze([...latestMessages]),
    logger,
    broadcast: () => {},
    ...overrides,
  };
}

export function textOf(block: ContentBlock | undefined): string {
  assert(block?.type === "text", "Expected a text content block");
  return block.text;
}

export function toolResult(contentBlocks?: ContentBlock[]): ToolResultContent {
  return {
    type: "tool_result",
    tool_use_id: "tu1",
    content: "Took a screenshot.",
    ...(contentBlocks ? { contentBlocks } : {}),
  };
}

export function makeCompactCtx(
  overrides: Partial<PostCompactContext> = {},
): PostCompactContext {
  return {
    history: [],
    requestId: "r1",
    conversationId: "c1",
    isNonInteractive: false,
    modelProfileKey: "text-only",
    logger,
    broadcast: () => {},
    ...overrides,
  };
}

export function makeToolCtx(
  overrides: Partial<PostToolUseContext> = {},
): PostToolUseContext {
  return {
    conversationId: "c1",
    toolResponse: toolResult(),
    messages: [],
    additionalContext: null,
    model: "text-only-model",
    maxInputTokens: 100_000,
    callSite: "mainAgent",
    supportsDynamicUi: true,
    logger,
    broadcast: () => {},
    ...overrides,
  };
}
