import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  composerModeSelectionFixture,
  modePickerProfiles,
} from "@/domains/chat/components/composer-configuration.test-utils";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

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
const modeSelection = composerModeSelectionFixture();
let prefs = { ...modeSelection.preferences };
const getSettings = mock(async () => ({ data: { preferences: prefs } }));
const patch = mock(async ({ body }: { body: Partial<typeof prefs> }) => {
  prefs = { ...prefs, ...body };
  return { data: { preferences: prefs } };
});
mock.module("@/generated/daemon/sdk.gen", () => ({
  configGet: async () => ({
    data: {
      llm: {
        profiles: Object.fromEntries(
          modePickerProfiles.map(({ name, ...profile }) => [name, profile]),
        ),
        profileOrder: modePickerProfiles.map((entry) => entry.name),
        activeProfile: "balanced",
      },
    },
  }),
  conversationsByIdGet: async () => ({
    data: { conversation: { inferenceProfile: null } },
  }),
  composerSettingsGet: getSettings,
  composerSettingsPatch: patch,
  conversationsByIdInferenceprofilePut: mock(async () => ({ data: {} })),
}));
import { useAutonomySelection } from "./use-autonomy-selection";
import { useConversationStore } from "@/stores/conversation-store";

const clients: QueryClient[] = [];
function setup(existingClient?: QueryClient) {
  const client =
    existingClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  clients.push(client);
  const hook = renderHook(() => useAutonomySelection(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return { ...hook, client };
}
beforeEach(() => {
  supported = true;
  capabilityError = false;
  useResolvedAssistantStore.setState({ assistantId: "assistant-1" });
  probeCapability.mockReset();
  probeCapability.mockImplementation(async () => supported === true);
  prefs = { ...modeSelection.preferences };
  getSettings.mockReset();
  getSettings.mockImplementation(async () => ({
    data: { preferences: prefs },
  }));
  overrides.clear();
  useConversationStore.getState().reset();
  useConversationStore.getState().setActiveConversationId("conv-1");
  setOverride.mockReset();
  setOverride.mockImplementation(async (_assistant, id, threshold) => {
    overrides.set(id, threshold);
  });
  setGlobal.mockClear();
  patch.mockClear();
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
});

test("a draft's autonomy selection parks the pending autonomy and saves the preference", async () => {
  useConversationStore.setState({
    activeConversationId: "draft-1",
    draftConversationIds: new Set(["draft-1"]),
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  await act(async () => {
    await hook.result.current.selectAutonomy("none");
  });
  expect(
    useConversationStore.getState().pendingDraftAutonomy.get("draft-1"),
  ).toBe("none");
  expect(setGlobal).not.toHaveBeenCalled();
  expect(setOverride).not.toHaveBeenCalled();
  expect(prefs.lastAutonomy).toBe("none");
});

test("an existing chat gets an explicit override even when matching the global default", async () => {
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  await act(async () => {
    await hook.result.current.selectAutonomy("medium");
  });
  expect(setOverride).toHaveBeenCalledWith("assistant-1", "conv-1", "medium");
  expect(setGlobal).not.toHaveBeenCalled();
});

test("an autonomy selection waits for unknown capability support before saving preferences", async () => {
  supported = undefined;
  let resolveSupport!: (value: boolean) => void;
  probeCapability.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        resolveSupport = resolve;
      }),
  );
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  let selection!: Promise<boolean>;
  act(() => {
    selection = hook.result.current.selectAutonomy("none");
  });
  await waitFor(() => expect(probeCapability).toHaveBeenCalledTimes(1));
  expect(patch).not.toHaveBeenCalled();
  expect(getSettings).not.toHaveBeenCalled();
  await act(async () => {
    resolveSupport(true);
    expect(await selection).toBe(true);
  });
  expect(overrides.get("conv-1")).toBe("none");
  expect(prefs.lastAutonomy).toBe("none");
  expect(patch).toHaveBeenCalledTimes(1);
});

test("a failed autonomy save restores the confirmed value", async () => {
  setOverride.mockImplementation(async () => {
    throw new Error("write failed");
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  let selection!: Promise<boolean>;
  act(() => {
    selection = hook.result.current.selectAutonomy("high");
  });
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  await act(async () => {
    expect(await selection).toBe(false);
  });
  expect(hook.result.current.autonomy).toBe("medium");
});

test("last-used autonomy follows selection order across composer remounts", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setOverride.mockImplementationOnce(async (_assistant, id, threshold) => {
    await gate;
    overrides.set(id, threshold);
  });
  const first = setup();
  await waitFor(() => expect(first.result.current.autonomy).toBe("medium"));
  let earlier!: Promise<boolean>;
  act(() => {
    earlier = first.result.current.selectAutonomy("none");
  });
  await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(1));
  first.unmount();
  act(() => {
    useConversationStore.getState().setActiveConversationId("conv-2");
  });
  const second = setup(first.client);
  await waitFor(() => expect(second.result.current.autonomy).toBe("medium"));
  let later!: Promise<boolean>;
  act(() => {
    later = second.result.current.selectAutonomy("high");
  });
  await waitFor(() => expect(overrides.get("conv-2")).toBe("high"));
  await act(async () => {
    release();
    expect(await Promise.all([earlier, later])).toEqual([true, true]);
  });
  expect(prefs.lastAutonomy).toBe("high");
});

test("legacy assistants select autonomy without calling the preferences endpoint", async () => {
  supported = false;
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  await act(async () => {
    await hook.result.current.selectAutonomy("low");
  });
  expect(setOverride).toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
});

test("an autonomy save finishing in another chat cannot replace its selection", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setOverride.mockImplementation(async (_assistant, id, threshold) => {
    await gate;
    overrides.set(id, threshold);
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.autonomy).toBe("medium"));
  let pending!: Promise<boolean>;
  act(() => {
    pending = hook.result.current.selectAutonomy("high");
  });
  act(() => {
    useConversationStore.getState().setActiveConversationId("conv-2");
    hook.rerender();
  });
  await act(async () => {
    release();
    await pending;
  });
  expect(hook.result.current.autonomy).toBe("medium");
  expect(overrides.get("conv-2")).toBeUndefined();
});

test("a failed pending autonomy promotion restores the confirmed choice", async () => {
  useConversationStore.getState().setPendingDraftAutonomy("conv-1", "none");
  setOverride.mockRejectedValueOnce(new Error("offline"));
  const hook = setup();
  await waitFor(() => expect(setOverride).toHaveBeenCalledTimes(1));
  expect(hook.result.current.autonomy).toBe("medium");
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
