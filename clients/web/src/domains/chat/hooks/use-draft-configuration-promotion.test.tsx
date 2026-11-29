import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// The promotion hook's writes: the profile leg rides the generated daemon
// client, the autonomy leg rides the threshold API. Same harness the
// selection suites established.
const overrides = new Map<string, string>();
const setOverride = mock(
  async (_assistant: string, id: string, threshold: string) => {
    overrides.set(id, threshold);
  },
);
mock.module("@/lib/threshold-api", () => ({
  getGlobalThresholds: async () => ({ interactive: "medium" }),
  getConversationOverride: async (_assistant: string, id: string) =>
    overrides.get(id) ?? null,
  setConversationOverride: setOverride,
  setGlobalThresholds: async () => {},
}));
const modelProfiles = new Map<string, string>();
const put = mock(
  async ({
    path,
    body,
  }: {
    path: { id: string };
    body: { profile: string };
  }) => {
    modelProfiles.set(path.id, body.profile);
    return { data: {} };
  },
);
mock.module("@/generated/daemon/sdk.gen", () => ({
  conversationsByIdInferenceprofilePut: put,
}));

import { useDraftConfigurationPromotion } from "./use-draft-configuration-promotion";
import { useConversationStore } from "@/stores/conversation-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

function setup() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  useConversationStore.getState().setActiveConversationId("conv-1");
  const hook = renderHook(() => useDraftConfigurationPromotion("assistant-1"), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return { ...hook, client };
}

beforeEach(() => {
  overrides.clear();
  modelProfiles.clear();
  setOverride.mockReset();
  setOverride.mockImplementation(
    async (_assistant: string, id: string, threshold: string) => {
      overrides.set(id, threshold);
    },
  );
  put.mockReset();
  put.mockImplementation(async ({ path, body }) => {
    modelProfiles.set(path.id, body.profile);
    return { data: {} };
  });
  useResolvedAssistantStore.setState({ assistantId: "assistant-1" });
  useConversationStore.setState({
    pendingDraftProfiles: new Map(),
    pendingDraftAutonomy: new Map(),
  });
});

afterEach(() => {
  cleanup();
});

test("a failed pending profile promotion restores the confirmed choice", async () => {
  useConversationStore
    .getState()
    .setPendingDraftProfile("conv-1", "quality-optimized");
  put.mockRejectedValueOnce(new Error("offline"));
  setup();
  await waitFor(() => {
    expect(
      useConversationStore.getState().pendingDraftProfiles.has("conv-1"),
    ).toBe(false);
  });
  expect(put).toHaveBeenCalledTimes(1);
  expect(modelProfiles.has("conv-1")).toBe(false);
});

test("a newer pending choice is promoted after an in-flight save settles", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementationOnce(async ({ path, body }) => {
    await gate;
    modelProfiles.set(path.id, body.profile);
    return { data: {} };
  });
  useConversationStore
    .getState()
    .setPendingDraftProfile("conv-1", "quality-optimized");
  setup();
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  act(() => {
    useConversationStore
      .getState()
      .setPendingDraftProfile("conv-1", "latency-optimized");
  });
  await act(async () => {
    release();
  });
  await waitFor(() => {
    expect(modelProfiles.get("conv-1")).toBe("latency-optimized");
    expect(
      useConversationStore.getState().pendingDraftProfiles.has("conv-1"),
    ).toBe(false);
  });
  expect(put).toHaveBeenCalledTimes(2);
});

test("a failed pending autonomy promotion restores the confirmed choice", async () => {
  useConversationStore.getState().setPendingDraftAutonomy("conv-1", "none");
  setOverride.mockRejectedValueOnce(new Error("offline"));
  setup();
  await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(1));
  expect(
    useConversationStore.getState().pendingDraftAutonomy.has("conv-1"),
  ).toBe(false);
});

test("a newer pending autonomy is promoted after an in-flight save settles", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setOverride.mockImplementationOnce(async (_assistant, id, threshold) => {
    await gate;
    overrides.set(id, threshold);
  });
  useConversationStore.getState().setPendingDraftAutonomy("conv-1", "none");
  setup();
  await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(1));
  act(() => {
    useConversationStore.getState().setPendingDraftAutonomy("conv-1", "high");
  });
  await act(async () => {
    release();
  });
  await waitFor(() => {
    expect(overrides.get("conv-1")).toBe("high");
    expect(
      useConversationStore.getState().pendingDraftAutonomy.has("conv-1"),
    ).toBe(false);
  });
  expect(setOverride).toHaveBeenCalledTimes(2);
});
