import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, mock, spyOn } from "bun:test";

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

// The current-turn boundary and the vision-rejection classifier are the real
// host helpers the plugin reaches through `@mycadet/plugin-api`; wire them
// into the mock so the tests exercise the shipped behavior rather than a
// stand-in.
import { lastToolResultUserMessageIndex } from "../../../../context/outbound-sanitize.js";
import { isVisionNotSupportedError } from "../../../../util/provider-error-patterns.js";
import {
  closeCaptionStore,
  initCaptionStore,
  resetCaptionCacheForTests,
} from "../src/caption-cache.js";
import * as imagePersistence from "../src/image-persist.js";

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
  visionModels: Set<string>;
  profiles: ModelProfileInfo[];
  provider: {
    name: string;
    sendMessage: (
      messages: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
  } | null;
  persistedCards: Array<{
    conversationId: string;
    text: string;
    metadata: Record<string, unknown>;
  }>;
  cardPersistenceFails: boolean;
}

function defaults(): VisionFixture {
  return {
    visionProfiles: new Set(["vision-profile"]),
    visionModels: new Set(),
    profiles: [
      profile("text-only", { label: "Text Only", isActive: true }),
      profile("vision-profile", { label: "Vision" }),
    ],
    provider: defaultProvider,
    persistedCards: [],
    cardPersistenceFails: false,
  };
}
const fixture = defaults();

// The plugin resolves an image block's bytes via `resolveMediaSourceData`.
// Media in these tests is inline base64, so mirror the real helper's base64
// branch; a workspace reference would return null (not exercised here).
const mockResolveMediaSourceData = (source: ImageContent["source"]) =>
  source.type === "base64"
    ? { data: source.data, media_type: source.media_type }
    : null;

mock.module("@mycadet/plugin-api", () => ({
  doesSupportVision: (arg: ModelProfileInfo | string) =>
    typeof arg === "string"
      ? fixture.visionModels.has(arg)
      : fixture.visionProfiles.has(arg.key),
  getModelProfiles: () => fixture.profiles,
  resolveMediaSourceData: mockResolveMediaSourceData,
  getConfiguredProvider: async () => fixture.provider,
  lastToolResultUserMessageIndex,
  isVisionNotSupportedError,
  persistSystemCard: async (opts: {
    conversationId: string;
    text: string;
    metadata: Record<string, unknown>;
  }) => {
    if (fixture.cardPersistenceFails) {
      throw new Error("card write failed");
    }
    fixture.persistedCards.push(opts);
    return "card-1";
  },
}));

export function useVisionFixture(): VisionFixture {
  const persistImage = spyOn(imagePersistence, "persistImage").mockReturnValue(
    "/workspace/data/attachments/mock-hash.png",
  );

  beforeEach(() => {
    Object.assign(fixture, defaults());
    resetCaptionCacheForTests();
  });

  // Back the caption cache's durable layer with a per-file temp store, the way
  // the plugin's `init` hook opens it in production.
  const STORAGE_DIR = mkdtempSync(join(tmpdir(), "image-fallback-test-"));
  initCaptionStore(STORAGE_DIR);

  afterAll(() => {
    persistImage.mockRestore();
    closeCaptionStore();
    rmSync(STORAGE_DIR, { recursive: true, force: true });
  });
  return fixture;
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
