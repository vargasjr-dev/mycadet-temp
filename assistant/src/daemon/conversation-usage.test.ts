import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import {
  createConversation,
  setUsageWriteFaultsForTesting,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { listUsageEvents } from "../persistence/llm-usage-store.js";
import { conversations } from "../persistence/schema/conversations.js";
import type { Provider, ProviderResponse } from "../providers/types.js";
import { UsageTrackingProvider } from "../providers/usage-tracking.js";
import type { PricingUsage } from "../usage/types.js";
import { resolvePricingForUsageWithOverrides } from "../util/pricing.js";
import { recordUsage } from "./conversation-usage.js";

await initializeDb();

function conversationTotals(id: string) {
  const row = getDb()
    .select()
    .from(conversations)
    .where(eq(conversations.id, id))
    .get();
  if (!row) {
    throw new Error(`conversation ${id} missing`);
  }
  return {
    totalInputTokens: row.totalInputTokens,
    totalOutputTokens: row.totalOutputTokens,
    totalEstimatedCost: row.totalEstimatedCost,
  };
}

// The attribution assertions resolve profiles/call sites through the real
// workspace config, so seed the fixtures the tests reference.
setConfig("llm", {
  profiles: {
    conversationProfile: {
      provider: "openai",
      model: "gpt-4o",
    },
    summaryProfile: {
      provider: "anthropic",
      model: "claude-haiku-3",
    },
  },
  callSites: {
    conversationSummarization: {
      profile: "summaryProfile",
    },
  },
});

describe("recordUsage", () => {
  beforeEach(() => {
    getDb().run(`DELETE FROM llm_usage_events`);
    setUsageWriteFaultsForTesting(undefined);
  });

  test("applies fast mode pricing when any response has speed: fast", () => {
    const conversation = createConversation({ title: "Fast mode" });
    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };

    // First response is standard, second is fast — should detect fast
    const rawResponses = [
      { usage: { speed: "standard" } },
      { usage: { speed: "fast" } },
    ];

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "anthropic",
        usageStats,
      },
      1_000_000,
      1_000_000,
      "claude-opus-4-6",
      () => {},
      "main_agent",
      "req-speed-1",
      0,
      0,
      rawResponses,
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);

    // With fast mode, pricing should use the 6x multiplier
    const fastUsage: PricingUsage = {
      directInputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      anthropicCacheCreation: null,
      speed: "fast",
    };
    const expectedPricing = resolvePricingForUsageWithOverrides(
      "anthropic",
      "claude-opus-4-6",
      fastUsage,
      [],
    );

    expect(events[0].estimatedCostUsd).toBe(
      expectedPricing.estimatedCostUsd ?? null,
    );
    // Sanity: fast should be 6x standard (claude-opus-4-6 at $5/$25 → $30 * 6 = $180)
    expect(expectedPricing.estimatedCostUsd).toBe(180);
  });

  test("stores direct input separately from Anthropic cache usage while keeping live totals combined", () => {
    const conversation = createConversation({ title: "Cache attribution" });
    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };
    const onEventMessages: unknown[] = [];

    const rawResponses = [
      {
        usage: {
          cache_creation: {
            ephemeral_5m_input_tokens: 173_619,
          },
        },
      },
      {
        usage: {
          cache_creation: {
            ephemeral_1h_input_tokens: 200_000,
          },
        },
      },
    ];

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "anthropic",
        usageStats,
      },
      3_420_218,
      11_768,
      "claude-opus-4-6",
      (msg) => onEventMessages.push(msg),
      "main_agent",
      "req-usage-1",
      373_619,
      3_046_461,
      rawResponses,
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);

    const expectedUsage: PricingUsage = {
      directInputTokens: 138,
      outputTokens: 11_768,
      cacheCreationInputTokens: 373_619,
      cacheReadInputTokens: 3_046_461,
      anthropicCacheCreation: {
        ephemeral_5m_input_tokens: 173_619,
        ephemeral_1h_input_tokens: 200_000,
      },
    };
    const expectedPricing = resolvePricingForUsageWithOverrides(
      "anthropic",
      "claude-opus-4-6",
      expectedUsage,
      [],
    );

    expect(events[0].conversationId).toBe(conversation.id);
    expect(events[0].requestId).toBe("req-usage-1");
    expect(events[0].inputTokens).toBe(138);
    expect(events[0].outputTokens).toBe(11_768);
    expect(events[0].cacheCreationInputTokens).toBe(373_619);
    expect(events[0].cacheReadInputTokens).toBe(3_046_461);
    expect(events[0].pricingStatus).toBe("priced");
    expect(events[0].estimatedCostUsd).toBe(
      expectedPricing.estimatedCostUsd ?? null,
    );

    expect(usageStats.inputTokens).toBe(3_420_218);
    expect(usageStats.outputTokens).toBe(11_768);
    expect(usageStats.estimatedCost).toBe(
      expectedPricing.estimatedCostUsd ?? 0,
    );

    expect(conversationTotals(conversation.id)).toEqual({
      totalInputTokens: 3_420_218,
      totalOutputTokens: 11_768,
      totalEstimatedCost: expectedPricing.estimatedCostUsd ?? 0,
    });

    expect(onEventMessages).toEqual([
      {
        type: "usage_update",
        conversationId: conversation.id,
        inputTokens: 3_420_218,
        outputTokens: 11_768,
        cacheCreationInputTokens: 373_619,
        cacheReadInputTokens: 3_046_461,
        totalInputTokens: 3_420_218,
        totalOutputTokens: 11_768,
        estimatedCost: expectedPricing.estimatedCostUsd ?? 0,
        model: "claude-opus-4-6",
      },
    ]);
  });

  test("manual provider usage tracking leaves conversation aggregate recording as the only ledger row", async () => {
    const conversation = createConversation({ title: "Manual tracking" });
    const response: ProviderResponse = {
      content: [{ type: "text", text: "ok" }],
      model: "gpt-5.4-mini",
      usage: {
        inputTokens: 1_000,
        outputTokens: 2_000,
      },
      stopReason: "end_turn",
    };
    const provider: Provider = {
      name: "openai",
      async sendMessage() {
        return response;
      },
    };
    const wrapped = new UsageTrackingProvider(provider);

    await wrapped.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      {
        config: {
          callSite: "mainAgent",
          usageTracking: "manual",
        },
      },
    );
    expect(listUsageEvents()).toHaveLength(0);

    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      response.usage.inputTokens,
      response.usage.outputTokens,
      response.model,
      () => {},
      "main_agent",
      "req-manual-1",
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: "main_agent",
      conversationId: conversation.id,
      requestId: "req-manual-1",
      provider: "openai",
      model: "gpt-5.4-mini",
      inputTokens: 1_000,
      outputTokens: 2_000,
    });
  });

  test("persists resolved main-agent attribution from input without changing totals", () => {
    const conversation = createConversation({ title: "Attribution input" });
    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      100,
      20,
      "gpt-4o",
      () => {},
      "main_agent",
      "req-attrib-1",
      0,
      0,
      undefined,
      1,
      undefined,
      {
        callSite: "mainAgent",
        overrideProfile: "conversationProfile",
      },
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: "main_agent",
      provider: "openai",
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 20,
      callSite: "mainAgent",
      inferenceProfile: "conversationProfile",
      inferenceProfileSource: "conversation",
    });
    expect(usageStats.inputTokens).toBe(100);
    expect(usageStats.outputTokens).toBe(20);
  });

  test("persists compaction attribution using the summary call-site profile", () => {
    const conversation = createConversation({ title: "Attribution compactor" });
    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "anthropic",
        usageStats,
      },
      500,
      80,
      "claude-haiku-3",
      () => {},
      "context_compactor",
      "req-attrib-2",
      0,
      0,
      undefined,
      1,
      undefined,
      // No override profile: an override wins selection at every call site
      // (covered by the main-agent test above), so attribution lands on the
      // call-site rung only when the turn carries no override.
      {
        callSite: "conversationSummarization",
      },
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: "context_compactor",
      provider: "anthropic",
      model: "claude-haiku-3",
      inputTokens: 500,
      outputTokens: 80,
      callSite: "conversationSummarization",
      inferenceProfile: "summaryProfile",
      inferenceProfileSource: "call_site",
    });
  });

  test("persists a pre-resolved attribution snapshot", () => {
    const conversation = createConversation({ title: "Attribution snapshot" });
    const usageStats = {
      inputTokens: 0,
      outputTokens: 0,
      estimatedCost: 0,
    };

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "anthropic",
        usageStats,
      },
      25,
      5,
      "claude-opus-4-6",
      () => {},
      "main_agent",
      "req-attrib-3",
      0,
      0,
      undefined,
      1,
      undefined,
      {
        callSite: "mainAgent",
        activeProfile: null,
        overrideProfile: null,
        callSiteProfile: null,
        appliedProfile: null,
        profileSource: "default",
        resolvedProvider: "anthropic",
        resolvedModel: "claude-opus-4-6",
      },
    );

    const events = listUsageEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      callSite: "mainAgent",
      inferenceProfile: null,
      inferenceProfileSource: "default",
    });
  });

  test("transient SQLITE_BUSY on the totals write never escapes and retries persist the totals", async () => {
    const conversation = createConversation({ title: "Busy heal" });
    const usageStats = { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
    // Sync attempt fails, first background retry fails, second succeeds.
    setUsageWriteFaultsForTesting({ count: 2, code: "SQLITE_BUSY" });

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      100,
      20,
      "gpt-4o",
      () => {},
      "main_agent",
    );

    // The throwing write must not have escaped into the caller, and the
    // in-memory accumulator must already reflect the event.
    expect(usageStats.inputTokens).toBe(100);
    expect(usageStats.outputTokens).toBe(20);

    await waitFor(
      () =>
        conversationTotals(conversation.id).totalInputTokens === 100 &&
        conversationTotals(conversation.id).totalOutputTokens === 20,
      { timeoutMs: 3_000 },
    );
  });

  test("exhausted retries are tolerated and the next usage event self-heals the totals", async () => {
    const conversation = createConversation({ title: "Exhausted retries" });
    const usageStats = { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
    // More failures than the sync attempt (1) plus the retry chain's
    // initial-plus-3-retries budget (4), so the first event's write is
    // dropped entirely.
    setUsageWriteFaultsForTesting({ count: 100, code: "SQLITE_BUSY" });

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      100,
      20,
      "gpt-4o",
      () => {},
      "main_agent",
    );

    // The retry chain burns five of the hundred faults (~750ms of jittered
    // backoff at a 50ms base) and gives up; let it settle before healing.
    await Bun.sleep(1_200);
    expect(conversationTotals(conversation.id).totalInputTokens).toBe(0);

    setUsageWriteFaultsForTesting(undefined);
    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      50,
      10,
      "gpt-4o",
      () => {},
      "main_agent",
    );

    // The second event's write carries the cumulative totals, healing the
    // dropped first write.
    await waitFor(
      () =>
        conversationTotals(conversation.id).totalInputTokens === 150 &&
        conversationTotals(conversation.id).totalOutputTokens === 30,
      { timeoutMs: 3_000 },
    );
  });

  test("a usage event landing mid-retry coalesces and stale totals never overwrite newer ones", async () => {
    const conversation = createConversation({ title: "Mid-retry coalesce" });
    const usageStats = { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
    // Sync attempt and the first two background attempts fail, leaving the
    // chain alive in backoff while the second event lands.
    setUsageWriteFaultsForTesting({ count: 3, code: "SQLITE_BUSY" });

    const ctx = {
      conversationId: conversation.id,
      providerName: "openai",
      usageStats,
    };
    recordUsage(ctx, 100, 20, "gpt-4o", () => {}, "main_agent");
    recordUsage(ctx, 50, 10, "gpt-4o", () => {}, "main_agent");

    await waitFor(
      () =>
        conversationTotals(conversation.id).totalInputTokens === 150 &&
        conversationTotals(conversation.id).totalOutputTokens === 30,
      { timeoutMs: 3_000 },
    );
    // Wait out any straggling coalesced write, then confirm nothing stale
    // landed after the cumulative totals.
    await Bun.sleep(300);
    expect(conversationTotals(conversation.id)).toMatchObject({
      totalInputTokens: 150,
      totalOutputTokens: 30,
    });
  });

  test("a non-retryable write error is tolerated without retrying", async () => {
    const conversation = createConversation({ title: "Corrupt tolerance" });
    const usageStats = { inputTokens: 0, outputTokens: 0, estimatedCost: 0 };
    setUsageWriteFaultsForTesting({ count: 1, code: "SQLITE_CORRUPT" });

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "openai",
        usageStats,
      },
      100,
      20,
      "gpt-4o",
      () => {},
      "main_agent",
    );

    // No background chain: the failure budget is spent on the sync attempt
    // and nothing retries afterwards.
    await Bun.sleep(300);
    expect(conversationTotals(conversation.id).totalInputTokens).toBe(0);
    expect(usageStats.inputTokens).toBe(100);
  });

  test("NaN token counts never reach persistence and a poisoned total self-heals", () => {
    const conversation = createConversation({ title: "NaN tolerance" });
    const usageStats = {
      inputTokens: Number.NaN,
      outputTokens: 5,
      estimatedCost: Number.NaN,
    };

    recordUsage(
      {
        conversationId: conversation.id,
        providerName: "anthropic",
        usageStats,
      },
      Number.NaN,
      10,
      "claude-opus-4-6",
      () => {},
      "main_agent",
    );

    const totals = conversationTotals(conversation.id);
    expect(totals.totalInputTokens).toBe(0);
    expect(totals.totalOutputTokens).toBe(15);
    expect(Number.isFinite(totals.totalEstimatedCost)).toBe(true);
  });
});
