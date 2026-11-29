import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { configGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";

// The same harness use-composer-configuration.test.tsx established: the
// generated daemon client mocked at module scope, the capability probe behind
// a switchable flag, and the threshold API as plain maps.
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
const modeSelection = composerModeSelectionFixture();
let prefs = { ...modeSelection.preferences };
const getSettings = mock(async () => ({ data: { preferences: prefs } }));
const modes = new Map<string, string>();
const put = mock(
  async ({
    path,
    body,
  }: {
    path: { id: string };
    body: { profile: string };
  }) => {
    modes.set(path.id, body.profile);
    return { data: {} };
  },
);
const patch = mock(async ({ body }: { body: Partial<typeof prefs> }) => {
  prefs = { ...prefs, ...body };
  return { data: { preferences: prefs } };
});
mock.module("@/generated/daemon/sdk.gen", () => ({
  configGet: async () => ({
    data: {
      llm: {
        profiles: Object.fromEntries(
          modePickerEntries().map(({ name, ...profile }) => [name, profile]),
        ),
        profileOrder: modePickerEntries().map((entry) => entry.name),
        activeProfile: "balanced",
      },
    },
  }),
  conversationsByIdGet: async ({ path }: { path: { id: string } }) => ({
    data: { conversation: { inferenceProfile: modes.get(path.id) ?? null } },
  }),
  composerSettingsGet: getSettings,
  composerSettingsPatch: patch,
  conversationsByIdInferenceprofilePut: put,
}));
import { useModeSelection } from "./use-mode-selection";
import { useConversationStore } from "@/stores/conversation-store";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import {
  composerModeSelectionFixture,
  modePickerProfiles,
} from "@/domains/chat/components/composer-configuration.test-utils";

function modePickerEntries() {
  return modePickerProfiles;
}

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
  useConversationStore.getState().setActiveConversationId(id ?? "conv-1");
  const hook = renderHook(() => useModeSelection(), {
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
  modes.clear();
  overrides.clear();
  useConversationStore.getState().reset();
  useConversationStore.getState().setActiveConversationId("conv-1");
  put.mockReset();
  put.mockImplementation(async ({ path, body }) => {
    modes.set(path.id, body.profile);
    return { data: {} };
  });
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

test.each(["draft model", "conversation model"])(
  "a %s selection waits for unknown capability support before saving preferences",
  async (scenario) => {
    supported = undefined;
    let resolveSupport!: (value: boolean) => void;
    probeCapability.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSupport = resolve;
        }),
    );
    if (scenario === "draft model") {
      useConversationStore.getState().registerDraftConversationId("conv-1");
    }
    const hook = setup();
    await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
    let selection!: Promise<boolean>;
    act(() => {
      selection = hook.result.current.selectMode("quality-optimized");
    });
    await waitFor(() => expect(probeCapability).toHaveBeenCalledTimes(1));
    expect(patch).not.toHaveBeenCalled();
    expect(getSettings).not.toHaveBeenCalled();
    await act(async () => {
      resolveSupport(true);
      expect(await selection).toBe(true);
    });
    expect(prefs.lastModeId).toBe("quality-optimized");
    expect(prefs.favoriteModeIds).toContain("quality-optimized");
    expect(patch).toHaveBeenCalledTimes(1);
  },
);

test.each(["unsupported", "logout"])(
  "a pending preference intent is discarded after %s",
  async (outcome) => {
    supported = undefined;
    let resolveSupport!: (value: boolean) => void;
    probeCapability.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSupport = resolve;
        }),
    );
    const hook = setup();
    await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
    let selection!: Promise<boolean>;
    act(() => {
      selection = hook.result.current.selectMode("quality-optimized");
    });
    await waitFor(() => expect(probeCapability).toHaveBeenCalledTimes(1));
    await act(async () => {
      if (outcome === "logout") {
        useComposerStore.getState().resetForLogout();
      }
      resolveSupport(outcome !== "unsupported");
      expect(await selection).toBe(true);
    });
    expect(modes.get("conv-1")).toBe("quality-optimized");
    expect(patch).not.toHaveBeenCalled();
    expect(getSettings).not.toHaveBeenCalled();
  },
);

test("existing conversations never inherit last-used settings on open", async () => {
  prefs = { ...prefs, lastModeId: "quality-optimized", lastAutonomy: "high" };
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  expect(hook.result.current.mode).toBe("balanced");
  expect(put).not.toHaveBeenCalled();
  expect(setOverride).not.toHaveBeenCalled();
});
test("rapid mode changes are serialized and the latest choice wins", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementation(async ({ path, body }) => {
    if (body.profile === "quality-optimized") {
      await gate;
    }
    modes.set(path.id, body.profile);
    return { data: {} };
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  let first!: Promise<boolean>;
  let second!: Promise<boolean>;
  act(() => {
    first = hook.result.current.selectMode("quality-optimized");
    second = hook.result.current.selectMode("latency-optimized");
  });
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  expect(hook.result.current.mode).toBe("latency-optimized");
  // The send gate's signal: a mode write is in flight for this scope.
  expect(
    Object.values(useComposerStore.getState().selectionSaving).some(
      (count) => count > 0,
    ),
  ).toBe(true);
  await act(async () => {
    release();
    await Promise.all([first, second]);
  });
  expect(modes.get("conv-1")).toBe("latency-optimized");
  expect(prefs.lastModeId).toBe("latency-optimized");
  expect(prefs.favoriteModeIds).toEqual([
    "auto",
    "balanced",
    "quality-optimized",
    "latency-optimized",
    "cost-optimized",
  ]);
});
test("failed saves restore the confirmed value and preserve preferences", async () => {
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  put.mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    expect(await hook.result.current.selectMode("quality-optimized")).toBe(
      false,
    );
  });
  expect(hook.result.current.mode).toBe("balanced");
  expect(prefs.lastModeId).toBeNull();
});
test("model changes wait for saved favorites before updating preferences", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  prefs = { ...prefs, favoriteModeIds: ["os-beta", "balanced"] };
  getSettings.mockImplementation(async () => {
    await gate;
    return { data: { preferences: prefs } };
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  let pending!: Promise<boolean>;
  act(() => {
    pending = hook.result.current.selectMode("quality-optimized");
  });
  await waitFor(() => expect(modes.get("conv-1")).toBe("quality-optimized"));
  expect(patch).not.toHaveBeenCalled();
  await act(async () => {
    release();
    expect(await pending).toBe(true);
  });
  expect(prefs.favoriteModeIds).toContain("os-beta");
  expect(prefs.lastModeId).toBe("quality-optimized");
});
test("failed preference reads cannot replace saved favorites with defaults", async () => {
  prefs = { ...prefs, favoriteModeIds: ["os-beta", "balanced"] };
  getSettings.mockRejectedValue(new Error("offline"));
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  await act(async () => {
    expect(await hook.result.current.selectMode("quality-optimized")).toBe(
      true,
    );
  });
  expect(patch).not.toHaveBeenCalled();
  expect(prefs.favoriteModeIds).toEqual(["os-beta", "balanced"]);
  expect(modes.get("conv-1")).toBe("quality-optimized");
});
test("a failed pending mode promotion restores the confirmed choice", async () => {
  useConversationStore
    .getState()
    .setPendingDraftProfile("conv-1", "quality-optimized");
  put.mockRejectedValueOnce(new Error("offline"));
  const hook = setup();
  await waitFor(() => {
    expect(hook.result.current.mode).toBe("balanced");
  });
  expect(
    useConversationStore.getState().pendingDraftProfiles.has("conv-1"),
  ).toBe(false);
  expect(put).toHaveBeenCalledTimes(1);
});
test("a newer pending choice is promoted after an in-flight save settles (failed: false)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementationOnce(async ({ path, body }) => {
    await gate;
    modes.set(path.id, body.profile);
    return { data: {} };
  });
  useConversationStore
    .getState()
    .setPendingDraftProfile("conv-1", "quality-optimized");
  const hook = setup();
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
    expect(modes.get("conv-1")).toBe("latency-optimized");
    expect(
      useConversationStore.getState().pendingDraftProfiles.has("conv-1"),
    ).toBe(false);
  });
  expect(hook.result.current.mode).toBe("latency-optimized");
  expect(put).toHaveBeenCalledTimes(2);
});
test("a save finishing in another chat cannot replace its selection", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementation(async ({ path, body }) => {
    await gate;
    modes.set(path.id, body.profile);
    return { data: {} };
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  let pending!: Promise<boolean>;
  act(() => {
    pending = hook.result.current.selectMode("quality-optimized");
  });
  act(() => {
    useConversationStore.getState().setActiveConversationId("conv-2");
  });
  await act(async () => {
    release();
    await pending;
  });
  expect(hook.result.current.mode).toBe("balanced");
  expect(modes.get("conv-2")).toBeUndefined();
});
test("last-used mode follows selection order across composer remounts", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementationOnce(async ({ path, body }) => {
    await gate;
    modes.set(path.id, body.profile);
    return { data: {} };
  });
  const first = setup();
  await waitFor(() => expect(first.result.current.modeReady).toBe(true));
  let earlier!: Promise<boolean>;
  act(() => {
    earlier = first.result.current.selectMode("os-beta");
  });
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  first.unmount();
  const second = setup("conv-2", first.client);
  await waitFor(() => expect(second.result.current.modeReady).toBe(true));
  let later!: Promise<boolean>;
  act(() => {
    later = second.result.current.selectMode("latency-optimized");
  });
  await waitFor(() => expect(modes.get("conv-2")).toBe("latency-optimized"));
  await act(async () => {
    release();
    expect(await Promise.all([earlier, later])).toEqual([true, true]);
  });
  expect(prefs.lastModeId).toBe("latency-optimized");
  expect(prefs.favoriteModeIds).toContain("os-beta");
});
test("a newly created model is saved as a favorite from the current config cache", async () => {
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  act(() => {
    hook.client.setQueryData(
      configGetQueryKey({ path: { assistant_id: "assistant-1" } }),
      {
        llm: {
          activeProfile: "balanced",
          profiles: {
            ...Object.fromEntries(
              modePickerEntries().map(({ name, ...profile }) => [
                name,
                profile,
              ]),
            ),
            "custom-new": {
              label: "Custom",
              provider: "anthropic",
              model: "claude-fable-5",
            },
          },
          profileOrder: [
            ...modePickerEntries().map((entry) => entry.name),
            "custom-new",
          ],
        },
      },
    );
  });
  await act(async () => {
    await hook.result.current.selectMode("custom-new");
  });
  await waitFor(() => expect(prefs.lastModeId).toBe("custom-new"));
  expect(prefs.favoriteModeIds).toContain("custom-new");
  await act(async () => {
    await hook.result.current.selectMode("balanced");
  });
  expect(prefs.favoriteModeIds).toContain("custom-new");
});

test("queued selections cannot write using a later login session", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  put.mockImplementation(async () => {
    await gate;
    return { data: {} };
  });
  const hook = setup();
  await waitFor(() => expect(hook.result.current.modeReady).toBe(true));
  let first!: Promise<boolean>;
  let second!: Promise<boolean>;
  act(() => {
    first = hook.result.current.selectMode("quality-optimized");
    second = hook.result.current.selectMode("latency-optimized");
  });
  await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  await act(async () => {
    useComposerStore.getState().resetForLogout();
    release();
    expect(await Promise.all([first, second])).toEqual([false, false]);
  });
  expect(put).toHaveBeenCalledTimes(1);
  expect(patch).not.toHaveBeenCalled();
});
