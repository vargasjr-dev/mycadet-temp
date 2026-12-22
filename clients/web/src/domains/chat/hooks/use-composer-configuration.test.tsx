import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { configGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";

// The mode selection flow moved to use-model-profile-selection.test.tsx (its hooks,
// its harness). This file covers the CONTEXT's remaining surface: the draft
// initialization gate and the send gate.
let supported: boolean | undefined = true;
let capabilityError = false;
const probeCapability = mock(async () => supported === true);
mock.module("@/hooks/use-assistant-capability", () => ({
  assistantCapabilityOptions: () => ({
    queryKey: ["test-capability"],
    queryFn: probeCapability,
    staleTime: 60_000,
  }),
  useAssistantCapabilityQuery: () => ({
    data: supported,
    isPending: supported === undefined && !capabilityError,
    isError: capabilityError,
  }),
}));
mock.module("@/lib/backwards-compat/complete-profile-snapshots", () => ({
  useSupportsCompleteProfileSnapshots: () => true,
}));
const setGlobal = mock(async () => {});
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
  setGlobalThresholds: setGlobal,
}));
let prefs = {
  lastModeId: null as string | null,
  lastAutonomy: null as string | null,
  favoriteModeIds: [] as string[],
};
const getCatalog = mock(async () => ({
  data: { profiles: [] as InferenceProfileSummary[] },
}));
const getSettings = mock(async () => ({ data: { preferences: prefs } }));
const put = mock(async () => ({ data: {} }));
mock.module("@/generated/daemon/sdk.gen", () => ({
  configGet: async () => ({
    data: {
      llm: {
        profiles: Object.fromEntries(
          modelProfileFixtures.map(({ name, ...profile }) => [name, profile]),
        ),
        profileOrder: modelProfileFixtures.map((entry) => entry.name),
        activeProfile: "balanced",
      },
    },
  }),
  conversationsByIdGet: async () => ({
    data: { conversation: { inferenceProfile: null } },
  }),
  composerSettingsGet: getSettings,
  inferenceProfilesGet: getCatalog,
  composerSettingsPatch: async () => ({ data: { preferences: prefs } }),
  conversationsByIdInferenceprofilePut: put,
}));
import { useComposerConfiguration } from "./use-composer-configuration";
import type { InferenceProfileSummary } from "@/generated/daemon/types.gen";
import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useComposerStore } from "@/domains/chat/composer-store";
import { modelProfileFixtures } from "@/domains/chat/components/composer-configuration.test-utils";

const clients: QueryClient[] = [];
function setup(id: string | null = "conv-1", existingClient?: QueryClient) {
  const client =
    existingClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  clients.push(client);
  const hook = renderHook(
    ({ conversationId }: { conversationId: string | undefined }) =>
      useComposerConfiguration("assistant-1", conversationId),
    {
      initialProps: { conversationId: id ?? undefined },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return { ...hook, client };
}
beforeEach(() => {
  supported = true;
  capabilityError = false;
  probeCapability.mockReset();
  probeCapability.mockImplementation(async () => supported === true);
  prefs = { lastModeId: null, lastAutonomy: null, favoriteModeIds: [] };
  getSettings.mockReset();
  getSettings.mockImplementation(async () => ({
    data: { preferences: prefs },
  }));
  overrides.clear();
  useConversationStore.getState().reset();
  useConversationStore.getState().setActiveConversationId("conv-1");
  put.mockReset();
  put.mockImplementation(async () => ({ data: {} }));
  setOverride.mockReset();
  setOverride.mockImplementation(async (_assistant, id, threshold) => {
    overrides.set(id, threshold);
  });
  setGlobal.mockClear();
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
});

async function configSettled(hook: ReturnType<typeof setup>) {
  await waitFor(() =>
    expect(
      hook.client.getQueryState(
        configGetQueryKey({ path: { assistant_id: "assistant-1" } }),
      )?.dataUpdateCount,
    ).toBeGreaterThan(0),
  );
}

test("a draft waits for its saved catalog-only profile before seeding", async () => {
  useConversationStore.setState({
    activeConversationId: "draft-catalog",
    draftConversationIds: new Set(["draft-catalog"]),
  });
  prefs.lastModeId = "catalog-only";
  useAssistantIdentityStore
    .getState()
    .setIdentity("Cadet", "0.14.2", "assistant-1");
  let resolveCatalog!: (value: {
    data: { profiles: InferenceProfileSummary[] };
  }) => void;
  getCatalog.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCatalog = resolve;
      }),
  );
  try {
    const hook = setup("draft-catalog");
    await waitFor(() => expect(resolveCatalog).toBeDefined());
    expect(hook.result.current.readyForDraft).toBe(false);
    await act(async () => {
      resolveCatalog({
        data: {
          profiles: [
            {
              name: "catalog-only",
              label: null,
              status: "active",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              availability: null,
            },
          ],
        },
      });
    });
    await waitFor(() => expect(hook.result.current.readyForDraft).toBe(true));
    expect(
      useConversationStore.getState().pendingDraftProfiles.get("draft-catalog"),
    ).toBe("catalog-only");
  } finally {
    act(() => useAssistantIdentityStore.getState().clearIdentity());
  }
});

test("draft init seeds the pending profile and autonomy defaults once", async () => {
  useConversationStore.setState({
    activeConversationId: "draft-1",
    draftConversationIds: new Set(["draft-1"]),
  });
  prefs = { ...prefs, lastModeId: "quality-optimized", lastAutonomy: "low" };
  const hook = setup(null);
  await waitFor(() => expect(hook.result.current.readyForDraft).toBe(true));
  expect(
    useConversationStore.getState().pendingDraftProfiles.get("draft-1"),
  ).toBe("quality-optimized");
  expect(
    useConversationStore.getState().pendingDraftAutonomy.get("draft-1"),
  ).toBe("low");
  expect(setGlobal).not.toHaveBeenCalled();
  expect(setOverride).not.toHaveBeenCalled();
});
test("a failed capability probe keeps a draft pending until saved choices can load", async () => {
  supported = undefined;
  capabilityError = true;
  useConversationStore.setState({
    activeConversationId: "draft-1",
    draftConversationIds: new Set(["draft-1"]),
  });
  prefs = { ...prefs, lastModeId: "quality-optimized", lastAutonomy: "none" };
  const hook = setup(null);
  await configSettled(hook);
  expect(hook.result.current.readyForDraft).toBe(false);
  expect(
    useConversationStore.getState().initializedDraftComposerIds.has("draft-1"),
  ).toBe(false);

  capabilityError = false;
  hook.rerender({ conversationId: undefined });
  expect(hook.result.current.readyForDraft).toBe(false);

  supported = true;
  hook.rerender({ conversationId: undefined });
  await waitFor(() => expect(hook.result.current.readyForDraft).toBe(true));
  expect(
    useConversationStore.getState().pendingDraftProfiles.get("draft-1"),
  ).toBe("quality-optimized");
  expect(
    useConversationStore.getState().pendingDraftAutonomy.get("draft-1"),
  ).toBe("none");
});
test.each([false, true])(
  "a failed refresh preserves a confirmed capability for new drafts (supported: %s)",
  async (knownSupport) => {
    supported = knownSupport;
    capabilityError = true;
    useConversationStore.setState({
      activeConversationId: "draft-1",
      draftConversationIds: new Set(["draft-1"]),
    });
    prefs = { ...prefs, lastModeId: "quality-optimized", lastAutonomy: "low" };
    const hook = setup(null);
    await waitFor(() => expect(hook.result.current.readyForDraft).toBe(true));
    expect(
      useConversationStore.getState().pendingDraftProfiles.get("draft-1"),
    ).toBe(knownSupport ? "quality-optimized" : "balanced");
    expect(
      useConversationStore.getState().pendingDraftAutonomy.get("draft-1"),
    ).toBe(knownSupport ? "low" : undefined);
  },
);
test("existing conversations never inherit last-used settings on open", async () => {
  prefs = { ...prefs, lastModeId: "quality-optimized", lastAutonomy: "high" };
  const hook = setup();
  await configSettled(hook);
  await waitFor(() => expect(hook.result.current.readyForDraft).toBe(true));
  expect(put).not.toHaveBeenCalled();
  expect(setOverride).not.toHaveBeenCalled();
});
test("the send gate's selection counter floors at zero per scope", () => {
  const store = useComposerStore.getState();
  store.bumpSelectionSaving("send-gate-test-scope", 1);
  expect(
    useComposerStore.getState().selectionSaving["send-gate-test-scope"],
  ).toBe(1);
  store.bumpSelectionSaving("send-gate-test-scope", 1);
  expect(
    useComposerStore.getState().selectionSaving["send-gate-test-scope"],
  ).toBe(2);
  store.bumpSelectionSaving("send-gate-test-scope", -1);
  expect(
    useComposerStore.getState().selectionSaving["send-gate-test-scope"],
  ).toBe(1);
  store.bumpSelectionSaving("send-gate-test-scope", -5);
  expect(
    useComposerStore.getState().selectionSaving["send-gate-test-scope"],
  ).toBe(0);
});
