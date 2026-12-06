/**
 * Tests for the profile delete-with-reassign flow, exercised through the
 * Profiles section so the kebab, the dialog, and the mutations run as a user
 * would drive them.
 *
 * The load-bearing behavior: a profile's schedules are found before it is
 * deleted, named in the dialog, and moved onto the replacement first. A
 * schedule move that fails must leave the profile in place.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createElement, type ReactNode } from "react";

import type {
  ConfigGetResponse,
  ProfileEntry,
} from "@/generated/daemon/types.gen";

import { renderHook } from "@testing-library/react";
import { conversationListQueryKey } from "@/utils/conversation-list-keys";


import { type ConversationListFilter } from "@/utils/conversation-list-keys";


import { screen } from "@testing-library/react";
import { Route, Routes, useLocation, useSearchParams } from "react-router";
import type { SkillsGetResponse } from "@/generated/daemon/types.gen";

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

let configPatchBodies: unknown[] = [];
let reassignBodies: Array<{ from: string; to: string }> = [];
let reassignFails = false;
let scheduleScanFails = false;
let profilesState: Record<string, ProfileEntry> = {};
let activeProfileState: string | null = null;
let schedulesByProfile: Record<
  string,
  Array<{ name: string; isDeferred: boolean }>
> = {};
let scheduleQueries: Array<Record<string, string> | undefined> = [];
/** When true, the scan parks until `releaseScheduleScan()` is called. */
let holdScheduleScan = false;
let releaseScheduleScan: (() => void) | null = null;

function configPayload(): ConfigGetResponse {
  return {
    llm: {
      profiles: profilesState,
      profileOrder: Object.keys(profilesState),
      activeProfile: activeProfileState,
      callSites: {},
    },
  } as ConfigGetResponse;
}

mock.module("@mycadet/design-library/components/toast", () => ({
  toast: { success: () => {}, error: () => {} },
  Toaster: () => null,
  ToastContent: () => null,
}));

const actualSdk = await import("@/generated/daemon/sdk.gen");

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...actualSdk,
  configGet: async () => ({ data: configPayload() }),
  configPatch: async (options?: { body?: unknown }) => {
    configPatchBodies.push(options?.body);
    return { data: configPayload() };
  },
  schedulesGet: async (options?: {
    query?: { inference_profile?: string; include_all?: string };
  }) => {
    scheduleQueries.push(options?.query);
    if (holdScheduleScan) {
      await new Promise<void>((resolve) => {
        releaseScheduleScan = resolve;
      });
    }
    if (scheduleScanFails) {
      throw new Error("network down");
    }
    return {
      data: {
        schedules:
          schedulesByProfile[options?.query?.inference_profile ?? ""] ?? [],
      },
    };
  },
  inferenceProfilesGet: async () => ({
    data: {
      profiles: Object.entries(profilesState).map(([name, entry]) => ({
        name,
        label: entry.label ?? null,
        provider: entry.provider ?? null,
        model: entry.model ?? null,
        status: entry.status ?? "active",
        availability: null,
      })),
    },
  }),
  schedulesReassignprofilePost: async (options?: {
    body?: { from: string; to: string };
  }) => {
    if (reassignFails) {
      return {
        data: undefined,
        error: { detail: "profile is gone" },
        response: new Response(null, { status: 400 }),
      };
    }
    reassignBodies.push(options!.body!);
    return {
      data: { reassigned: options!.body ? 1 : 0 },
      error: undefined,
      response: new Response(null, { status: 200 }),
    };
  },
}));

const { configGetQueryKey } =
  await import("@/generated/daemon/@tanstack/react-query.gen");
const { ProfilesSection } =
  await import("@/domains/settings/ai/profiles-section");
const { useAssistantIdentityStore } =
  await import("@/stores/assistant-identity-store");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  client.setQueryData(
    configGetQueryKey({ path: { assistant_id: "asst-1" } }),
    configPayload(),
  );
  return createElement(QueryClientProvider, { client }, children);
}

function renderSection() {
  return render(
    <Wrapper>
      <ProfilesSection
        assistantId="asst-1"
        config={configPayload()}
        selectedProfileName={null}
        onOpenProfile={() => {}}
        onCreateProfile={() => {}}
        onProfileDeleted={() => {}}
      />
    </Wrapper>,
  );
}

async function clickDelete(profileLabel: string): Promise<void> {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-label="Actions for ${profileLabel}"]`,
  );
  if (!trigger) {
    throw new Error(`expected a kebab trigger for "${profileLabel}"`);
  }
  act(() => {
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    trigger.click();
  });
  const menu = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[role="menu"]');
    if (!el) {
      throw new Error("menu did not open");
    }
    return el;
  });
  const item = Array.from(menu.querySelectorAll('[role="menuitem"]')).find(
    (el) => el.textContent?.trim() === "Delete",
  );
  if (!item) {
    throw new Error("expected a Delete menu item");
  }
  fireEvent.click(item);
}

async function waitForDialog(): Promise<void> {
  await waitFor(() => {
    expect(document.body.textContent).toContain("Choose a Replacement Profile");
  });
}

function replacementTrigger(): HTMLButtonElement {
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Replacement profile"]',
  );
  if (!trigger) {
    throw new Error("expected the replacement picker");
  }
  return trigger;
}

/** The label the picker currently shows, i.e. the selected replacement. */
function selectedReplacementLabel(): string {
  return replacementTrigger().textContent?.trim() ?? "";
}

/** Opens the picker and returns every offered option label, in order. */
async function replacementOptionLabels(): Promise<string[]> {
  fireEvent.click(replacementTrigger());
  const options = await waitFor(() => {
    const found = document.querySelectorAll<HTMLElement>('[role="option"]');
    if (found.length === 0) {
      throw new Error("picker did not open");
    }
    return found;
  });
  return Array.from(options).map((o) => o.textContent?.trim() ?? "");
}

async function chooseReplacement(label: string): Promise<void> {
  await replacementOptionLabels();
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((o) => o.textContent?.trim() === label);
  if (!option) {
    throw new Error(`expected a replacement option "${label}"`);
  }
  fireEvent.click(option);
}

function confirmButton(): HTMLButtonElement {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).find((b) => b.textContent?.includes("Reassign and Delete"));
  if (!button) {
    throw new Error("expected the confirm button");
  }
  return button;
}

beforeEach(() => {
  useAssistantIdentityStore.getState().setIdentity("Test", "0.12.0", "asst-1");
  configPatchBodies = [];
  reassignBodies = [];
  reassignFails = false;
  scheduleScanFails = false;
  activeProfileState = "balanced";
  schedulesByProfile = {};
  scheduleQueries = [];
  holdScheduleScan = false;
  releaseScheduleScan = null;
  profilesState = {
    balanced: {
      label: "Balanced",
      provider: "cadet",
      model: "claude-sonnet-4-6",
    },
    "my-custom": {
      label: "My Custom",
      provider: "anthropic",
      model: "claude-opus-4-8",
    },
    "other-custom": {
      label: "Other Custom",
      provider: "anthropic",
      model: "claude-opus-4-8",
    },
  };
});

afterEach(() => {
  cleanup();
  useAssistantIdentityStore.getState().clearIdentity();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("profile delete flow - schedule scan", () => {
  test("a profile with no references and no schedules deletes straight away", async () => {
    renderSection();
    await clickDelete("My Custom");

    await waitFor(() => {
      expect(configPatchBodies.length).toBe(1);
    });
    expect(configPatchBodies[0]).toEqual({
      llm: {
        profiles: { "my-custom": null },
        profileOrder: ["balanced", "other-custom"],
      },
    });
    expect(document.body.textContent).not.toContain(
      "Choose a Replacement Profile",
    );
  });

  test("schedules pinned to the profile open the dialog and are named", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
      { name: "Inbox triage", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(document.body.textContent).toContain("runs 2 schedules");
    expect(document.body.textContent).toContain("Morning digest");
    expect(document.body.textContent).toContain("Inbox triage");
    expect(configPatchBodies.length).toBe(0);
  });

  test("a long schedule list is truncated with an 'and N more' tail", async () => {
    schedulesByProfile["my-custom"] = Array.from({ length: 12 }, (_, i) => ({
      name: `Schedule ${i + 1}`,
      isDeferred: false,
    }));
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(document.body.textContent).toContain("runs 12 schedules");
    expect(document.body.textContent).toContain("Schedule 5");
    expect(document.body.textContent).not.toContain("Schedule 6");
    expect(document.body.textContent).toContain("and 7 more");
  });

  test("the scan asks for hidden rows so its count matches what moves", async () => {
    renderSection();
    await clickDelete("My Custom");

    await waitFor(() => {
      expect(scheduleQueries.length).toBe(1);
    });
    expect(scheduleQueries[0]).toEqual({
      inference_profile: "my-custom",
      include_all: "true",
    });
  });

  test("deferred reminders are counted alongside the named schedules", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
      { name: "Deferred wake", isDeferred: true },
      { name: "Deferred wake", isDeferred: true },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(document.body.textContent).toContain(
      "runs 1 schedule and 2 reminders",
    );
    // Reminders share one generated name, so they are counted, never listed.
    expect(document.body.textContent).toContain("Morning digest");
    expect(document.body.textContent).not.toContain("Deferred wake");
  });

  test("deferred reminders alone are enough to open the dialog", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Deferred wake", isDeferred: true },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(document.body.textContent).toContain("runs 1 reminder");
    expect(configPatchBodies.length).toBe(0);

    fireEvent.click(confirmButton());
    await waitFor(() => {
      expect(configPatchBodies.length).toBe(1);
    });
    expect(reassignBodies).toEqual([{ from: "my-custom", to: "balanced" }]);
  });

  test("a failed schedule scan warns instead of deleting blind", async () => {
    scheduleScanFails = true;
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(document.body.textContent).toContain(
      "We could not check which schedules use this profile",
    );
    expect(configPatchBodies.length).toBe(0);
  });
});

describe("profile delete flow - pending state", () => {
  test("the row and its kebab go inert while the scan is in flight", async () => {
    holdScheduleScan = true;
    renderSection();
    await clickDelete("My Custom");

    const kebab = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Actions for My Custom"]',
      );
      if (!el?.disabled) {
        throw new Error("kebab is not disabled yet");
      }
      return el;
    });
    const row = kebab.closest('[data-slot="list-row"]');
    expect(row?.className).toContain("opacity-60");

    // Only the profile being deleted goes inert.
    const otherKebab = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for Other Custom"]',
    );
    expect(otherKebab?.disabled).toBe(false);

    act(() => {
      releaseScheduleScan?.();
    });
    await waitFor(() => {
      expect(
        document.querySelector<HTMLButtonElement>(
          'button[aria-label="Actions for Other Custom"]',
        ),
      ).not.toBeNull();
      expect(configPatchBodies.length).toBe(1);
    });
  });
});

describe("profile delete flow - replacement preselection", () => {
  test("the current default profile is preselected", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(selectedReplacementLabel()).toBe("Balanced");
    expect(confirmButton().disabled).toBe(false);
  });

  test("the cloud default stays offered alongside the user profiles", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(await replacementOptionLabels()).toEqual([
      "Balanced",
      "Other Custom",
    ]);
  });

  test("cloud profiles that are not the default are offered too", async () => {
    profilesState["quality"] = {
      label: "Quality",
      provider: "anthropic",
      model: "claude-opus-4-8",
    };
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(await replacementOptionLabels()).toEqual([
      "Balanced",
      "Other Custom",
      "Quality",
    ]);
  });

  test("deleting the default preselects the user's own profile over managed ones", async () => {
    profilesState["quality"] = {
      label: "Quality",
      provider: "anthropic",
      model: "claude-opus-4-8",
    };
    activeProfileState = "my-custom";
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(await replacementOptionLabels()).toEqual([
      "Balanced",
      "Other Custom",
      "Quality",
    ]);
    expect(selectedReplacementLabel()).toBe("Other Custom");
  });
});

describe("profile delete flow - disabled replacements", () => {
  beforeEach(() => {
    profilesState["retired"] = {
      label: "Retired",
      status: "disabled",
      provider: "anthropic",
      model: "claude-opus-4-8",
    };
  });

  test("a disabled profile cannot be chosen when schedules are moving", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(await replacementOptionLabels()).toEqual([
      "Balanced",
      "Other Custom",
      "Retired (Disabled)",
    ]);
    const retired = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((o) => o.textContent?.trim() === "Retired (Disabled)");
    expect(retired?.getAttribute("aria-disabled")).toBe("true");

    // Clicking it is inert, so the preselected replacement survives.
    fireEvent.click(retired!);
    expect(selectedReplacementLabel()).toBe("Balanced");
  });

  test("a disabled profile stays selectable when no schedule moves", async () => {
    // Deleting the default opens the dialog with no schedules in scope, so
    // nothing goes through the reassign endpoint and its refusal of disabled
    // targets does not apply.
    activeProfileState = "my-custom";
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    await replacementOptionLabels();
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((o) => o.textContent?.trim() === "Retired (Disabled)");
    // Radix omits `aria-disabled` on enabled options rather than setting it
    // to "false", so assert it is not disabled. The click below is the real
    // proof that a disabled profile stays choosable as a replacement.
    expect(option?.getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(option!);
    expect(selectedReplacementLabel()).toBe("Retired (Disabled)");
  });

  test("the preselection skips a disabled profile when schedules are moving", async () => {
    // No active default to fall back on, so preselection walks the list and
    // must not land on the disabled entry.
    activeProfileState = null;
    profilesState = {
      retired: profilesState.retired!,
      "my-custom": profilesState["my-custom"]!,
      "other-custom": profilesState["other-custom"]!,
    };
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    expect(selectedReplacementLabel()).toBe("Other Custom");
  });
});

describe("profile delete flow - reassign then delete", () => {
  test("schedules move to the replacement before the profile is deleted", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    await chooseReplacement("Other Custom");
    fireEvent.click(confirmButton());

    await waitFor(() => {
      expect(configPatchBodies.length).toBe(1);
    });
    expect(reassignBodies).toEqual([{ from: "my-custom", to: "other-custom" }]);
    expect(configPatchBodies[0]).toEqual({
      llm: {
        profiles: { "my-custom": null },
        profileOrder: ["balanced", "other-custom"],
      },
    });
  });

  test("a failed schedule move blocks the delete and says why", async () => {
    schedulesByProfile["my-custom"] = [
      { name: "Morning digest", isDeferred: false },
    ];
    reassignFails = true;
    renderSection();
    await clickDelete("My Custom");
    await waitForDialog();

    fireEvent.click(confirmButton());

    await waitFor(() => {
      // The endpoint's own reason, not a fixed "something failed" string: on a
      // destructive flow the user has to know what to change.
      expect(document.body.textContent).toContain(
        "profile is gone. The profile was not deleted.",
      );
    });
    expect(configPatchBodies.length).toBe(0);
    expect(document.body.textContent).toContain("Choose a Replacement Profile");
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-actions-archive-optimistic.test.tsx
/**
 * Tests for the optimistic archive / unarchive paths in
 * `useConversationActions`.
 *
 * **The bug these tests guard against.** Archive used to await the network
 * call (and a follow-up conversation-list refresh) before patching the
 * TanStack Query cache, which meant the archived row stayed visible in
 * the sidebar for the full duration of the round trip. Unarchive had the
 * inverse problem — patched only after the API resolved. Both paths now
 * use the TanStack-recommended `useMutation` lifecycle with optimistic
 * updates in `onMutate`, snapshot-based rollback in `onError`, and
 * full cache invalidation in `onSettled`.
 *
 * Each `useMutation` follows:
 *   `onMutate`  → `cancelQueries`, snapshot, optimistic `setQueryData`
 *   `onError`   → restore snapshot
 *   `onSettled` → `invalidateQueries` (refetch from server)
 *
 * The `mutate()` call is fire-and-forget; `onMutate` runs as a microtask
 * before `mutationFn` starts. Tests use the `act()` / use_conversation_actions_archive_optimistic__deferred pattern:
 *   1. Wrap the handler call in `await act(async () => { handle(...) })`
 *      to flush `onMutate` microtasks.
 *   2. Assert the cache reflects the optimistic value.
 *   3. Resolve the use_conversation_actions_archive_optimistic__deferred API mock inside a second `act()`.
 *   4. Assert the post-resolution state (or rollback, for error tests).
 */

// ---------------------------------------------------------------------------
// Module mocks. Archive/unarchive impls are pulled from module-level holders
// so each test can inject a use_conversation_actions_archive_optimistic__deferred or failing implementation. The mock
// spreads the real module so unrelated consumers in the import graph keep
// working — we only override the functions whose timing the hook controls.
// ---------------------------------------------------------------------------

type ArchiveImpl = (opts: {
  path: { assistant_id: string; id: string };
  throwOnError: boolean;
}) => Promise<{ data: undefined; response: { ok: boolean } }>;

let use_conversation_actions_archive_optimistic__archiveImpl: ArchiveImpl =
  async () => ({
    data: undefined,
    response: { ok: true },
  });
let use_conversation_actions_archive_optimistic__unarchiveImpl: ArchiveImpl =
  async () => ({
    data: undefined,
    response: { ok: true },
  });

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsByIdArchivePost: (opts: {
    path: { assistant_id: string; id: string };
    throwOnError: boolean;
  }) => use_conversation_actions_archive_optimistic__archiveImpl(opts),
  conversationsByIdUnarchivePost: (opts: {
    path: { assistant_id: string; id: string };
    throwOnError: boolean;
  }) => use_conversation_actions_archive_optimistic__unarchiveImpl(opts),
}));

// Stub haptics — Capacitor's web shim works fine in a node test environment,
// but stubbing avoids the unrelated side-effect noise.
mock.module("@/utils/haptics", () => ({
  haptic: { medium: () => {}, light: () => {} },
}));

const { useConversationActions } =
  await import("@/domains/chat/hooks/use-conversation-actions");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const use_conversation_actions_archive_optimistic__ASSISTANT_ID = "asst-1";

function use_conversation_actions_archive_optimistic__makeConversation(
  overrides: Partial<Conversation> = {},
): Conversation {
  return { conversationId: "conv-1", ...overrides };
}

function use_conversation_actions_archive_optimistic__seedClient(
  conversations: Conversation[],
): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    conversationListQueryKey(
      use_conversation_actions_archive_optimistic__ASSISTANT_ID,
    ),
    listPage(conversations),
  );
  return client;
}

function use_conversation_actions_archive_optimistic__setupHook(opts: {
  conversations: Conversation[];
  activeConversationId?: string | null;
}) {
  const client = use_conversation_actions_archive_optimistic__seedClient(
    opts.conversations,
  );
  const switchCalls: string[] = [];
  const startNewCalls: number[] = [];

  const { result } = renderHook(
    () =>
      useConversationActions({
        assistantId: use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        activeConversationId: opts.activeConversationId ?? null,
        conversations: opts.conversations,
        switchConversation: (conversationId: string) => {
          switchCalls.push(conversationId);
        },
        startNewConversation: () => {
          startNewCalls.push(Date.now());
        },
        prePinGroupIdsRef: { current: new Map() },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );

  return {
    result,
    client,
    switchCalls,
    startNewCalls,
  };
}

function use_conversation_actions_archive_optimistic__readArchived(
  client: QueryClient,
  conversationId: string,
): number | undefined {
  const list = client.getQueryData<ConversationListPage>(
    conversationListQueryKey(
      use_conversation_actions_archive_optimistic__ASSISTANT_ID,
    ),
  )?.conversations;
  return list?.find((c) => c.conversationId === conversationId)?.archivedAt;
}

/** Manually-controlled promise for staging in-flight API states in tests. */
function use_conversation_actions_archive_optimistic__deferred<
  T = { data: undefined; response: { ok: boolean } },
>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  use_conversation_actions_archive_optimistic__archiveImpl = async () => ({
    data: undefined,
    response: { ok: true },
  });
  use_conversation_actions_archive_optimistic__unarchiveImpl = async () => ({
    data: undefined,
    response: { ok: true },
  });
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

describe("handleArchiveConversation — optimistic update", () => {
  test("patches archivedAt in the cache before the API resolves", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    const d = use_conversation_actions_archive_optimistic__deferred();
    use_conversation_actions_archive_optimistic__archiveImpl = () => d.promise;

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    // The optimistic patch is the whole point — assert it lands without
    // waiting for the network round trip to complete.
    expect(
      use_conversation_actions_archive_optimistic__readArchived(
        client,
        "conv-1",
      ),
    ).toEqual(expect.any(Number));

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("switches to the next foreground conversation before the API resolves", async () => {
    const archived =
      use_conversation_actions_archive_optimistic__makeConversation({
        conversationId: "active",
      });
    const next = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "next",
    });
    const { result, switchCalls } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [archived, next],
        activeConversationId: "active",
      });

    const d = use_conversation_actions_archive_optimistic__deferred();
    use_conversation_actions_archive_optimistic__archiveImpl = () => d.promise;

    await act(async () => {
      result.current.handleArchiveConversation(archived);
    });

    // The switch fires synchronously, before the network round trip.
    expect(switchCalls).toEqual(["next"]);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("rolls back the cache patch when the API rejects", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    use_conversation_actions_archive_optimistic__archiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    // onError restores the snapshot — `archivedAt` reverts to `undefined`
    // so the row reappears in the active sidebar.
    await waitFor(() => {
      expect(
        use_conversation_actions_archive_optimistic__readArchived(
          client,
          "conv-1",
        ),
      ).toBeUndefined();
    });
  });

  test("invalidates conversation caches on success", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    // Seed the archived cache — onSettled should invalidate it.
    client.setQueryData(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
      listPage([]),
    );
    const beforeState = client.getQueryState(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
    );
    expect(beforeState?.isInvalidated).toBe(false);

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(
          use_conversation_actions_archive_optimistic__ASSISTANT_ID,
          ARCHIVED_FILTER,
        ),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("invalidates conversation caches even on error", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    client.setQueryData(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
      listPage([]),
    );

    use_conversation_actions_archive_optimistic__archiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    // onSettled runs on both success and error — cache is invalidated so
    // TanStack Query refetches the server-authoritative state.
    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(
          use_conversation_actions_archive_optimistic__ASSISTANT_ID,
          ARCHIVED_FILTER,
        ),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Unarchive
// ---------------------------------------------------------------------------

describe("handleUnarchiveConversation — optimistic update", () => {
  test("clears archivedAt in the cache before the API resolves", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    const d = use_conversation_actions_archive_optimistic__deferred();
    use_conversation_actions_archive_optimistic__unarchiveImpl = () =>
      d.promise;

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    // The optimistic clear lands before the API resolves —
    // mirroring the archive path.
    await waitFor(() => {
      expect(
        use_conversation_actions_archive_optimistic__readArchived(
          client,
          "conv-1",
        ),
      ).toBeUndefined();
    });

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("rolls back to the prior archivedAt when the API rejects", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    use_conversation_actions_archive_optimistic__unarchiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    // The original timestamp is restored — the row re-archives in the UI.
    await waitFor(() => {
      expect(
        use_conversation_actions_archive_optimistic__readArchived(
          client,
          "conv-1",
        ),
      ).toBe(1234);
    });
  });

  test("invalidates conversation caches on success", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    client.setQueryData(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
      listPage([conv]),
    );
    const beforeState = client.getQueryState(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
    );
    expect(beforeState?.isInvalidated).toBe(false);

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(
          use_conversation_actions_archive_optimistic__ASSISTANT_ID,
          ARCHIVED_FILTER,
        ),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("invalidates conversation caches even on error", async () => {
    const conv = use_conversation_actions_archive_optimistic__makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } =
      use_conversation_actions_archive_optimistic__setupHook({
        conversations: [conv],
      });

    client.setQueryData(
      conversationListQueryKey(
        use_conversation_actions_archive_optimistic__ASSISTANT_ID,
        ARCHIVED_FILTER,
      ),
      listPage([conv]),
    );

    use_conversation_actions_archive_optimistic__unarchiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(
          use_conversation_actions_archive_optimistic__ASSISTANT_ID,
          ARCHIVED_FILTER,
        ),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-actions-unread-count.test.tsx
/**
 * Optimistic maintenance of the server-side unread count by the seen/unseen
 * actions in `useConversationActions`.
 *
 * The count is authoritative on the server, so the client's job is to keep
 * the badge honest between the user's click and the settle-time refetch:
 * apply a delta that matches the mutation's semantics, revert exactly that
 * delta if the write fails, and invalidate so the server reconciles any
 * drift (including unread messages that landed mid-flight).
 *
 * Reversal is delta-based rather than snapshot-based on purpose: a snapshot
 * restore would discard a concurrent mutation's adjustment.
 *
 * Test shape follows `use-conversation-actions-archive-optimistic.test.tsx`:
 * `mutate()` is fire-and-forget, so each case wraps the handler call in
 * `act()` to flush `onMutate`, asserts the optimistic value, then resolves
 * or rejects the use_conversation_actions_unread_count__deferred API mock.
 */

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

type SeenImpl = (opts: unknown) => Promise<unknown>;

let use_conversation_actions_unread_count__seenImpl: SeenImpl = async () => ({
  data: undefined,
  response: { ok: true, status: 200 },
});
let use_conversation_actions_unread_count__unreadImpl: SeenImpl = async () => ({
  data: undefined,
  response: { ok: true, status: 200 },
});
let use_conversation_actions_unread_count__seenBulkImpl: SeenImpl =
  async () => ({
    data: undefined,
    response: { ok: true, status: 200 },
  });

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsSeenPost: (opts: unknown) =>
    use_conversation_actions_unread_count__seenImpl(opts),
  conversationsUnreadPost: (opts: unknown) =>
    use_conversation_actions_unread_count__unreadImpl(opts),
  conversationsSeenBulkPost: (opts: unknown) =>
    use_conversation_actions_unread_count__seenBulkImpl(opts),
}));

mock.module("@/utils/haptics", () => ({
  haptic: { medium: () => {}, light: () => {} },
}));

const { useConversationActions } =
  await import("@/domains/chat/hooks/use-conversation-actions");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const use_conversation_actions_unread_count__ASSISTANT_ID = "asst-1";

function use_conversation_actions_unread_count__makeConversation(
  overrides: Partial<Conversation> = {},
): Conversation {
  return { conversationId: "conv-1", ...overrides };
}

function use_conversation_actions_unread_count__setupHook(opts: {
  conversations: Conversation[];
  unreadCount?: number | null;
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    conversationListQueryKey(
      use_conversation_actions_unread_count__ASSISTANT_ID,
    ),
    listPage(opts.conversations),
  );
  if (opts.unreadCount !== undefined) {
    client.setQueryData(
      unreadConversationCountQueryKey(
        use_conversation_actions_unread_count__ASSISTANT_ID,
      ),
      opts.unreadCount,
    );
  }

  const { result } = renderHook(
    () =>
      useConversationActions({
        assistantId: use_conversation_actions_unread_count__ASSISTANT_ID,
        activeConversationId: null,
        conversations: opts.conversations,
        switchConversation: () => {},
        startNewConversation: () => {},
        prePinGroupIdsRef: { current: new Map() },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );

  return { result, client };
}

function use_conversation_actions_unread_count__readCount(
  client: QueryClient,
): number | null | undefined {
  return client.getQueryData<number | null>(
    unreadConversationCountQueryKey(
      use_conversation_actions_unread_count__ASSISTANT_ID,
    ),
  );
}

function use_conversation_actions_unread_count__deferred<
  T = { data: undefined; response: { ok: boolean } },
>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  use_conversation_actions_unread_count__seenImpl = async () => ({
    data: undefined,
    response: { ok: true, status: 200 },
  });
  use_conversation_actions_unread_count__unreadImpl = async () => ({
    data: undefined,
    response: { ok: true, status: 200 },
  });
  use_conversation_actions_unread_count__seenBulkImpl = async () => ({
    data: undefined,
    response: { ok: true, status: 200 },
  });
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Mark read
// ---------------------------------------------------------------------------

describe("handleMarkConversationRead unread count", () => {
  test("decrements before the API resolves", async () => {
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: true,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    const d = use_conversation_actions_unread_count__deferred();
    use_conversation_actions_unread_count__seenImpl = () => d.promise;

    await act(async () => {
      result.current.handleMarkConversationRead(conv);
    });

    expect(use_conversation_actions_unread_count__readCount(client)).toBe(3);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("reverts the decrement when the API rejects", async () => {
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: true,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    use_conversation_actions_unread_count__seenImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleMarkConversationRead(conv);
    });

    await waitFor(() => {
      expect(use_conversation_actions_unread_count__readCount(client)).toBe(4);
    });
  });

  test("does not decrement for a row that never contributed to the count", async () => {
    // An archived row carries unread state but is excluded from the badge,
    // so marking it read must not move the count.
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: true,
      archivedAt: 1234,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    const d = use_conversation_actions_unread_count__deferred();
    use_conversation_actions_unread_count__seenImpl = () => d.promise;

    await act(async () => {
      result.current.handleMarkConversationRead(conv);
    });

    expect(use_conversation_actions_unread_count__readCount(client)).toBe(4);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("invalidates the count on settle so the server reconciles drift", async () => {
    // An assistant reply landing mid-flight makes the optimistic value stale;
    // the refetch is what corrects it.
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: true,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    expect(
      client.getQueryState(
        unreadConversationCountQueryKey(
          use_conversation_actions_unread_count__ASSISTANT_ID,
        ),
      )?.isInvalidated,
    ).toBe(false);

    await act(async () => {
      result.current.handleMarkConversationRead(conv);
    });

    await waitFor(() => {
      expect(
        client.getQueryState(
          unreadConversationCountQueryKey(
            use_conversation_actions_unread_count__ASSISTANT_ID,
          ),
        )?.isInvalidated,
      ).toBe(true);
    });
  });

  test("leaves an unavailable count untouched", async () => {
    // `null` means the assistant does not serve the endpoint.
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: true,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: null,
      },
    );

    const d = use_conversation_actions_unread_count__deferred();
    use_conversation_actions_unread_count__seenImpl = () => d.promise;

    await act(async () => {
      result.current.handleMarkConversationRead(conv);
    });

    expect(use_conversation_actions_unread_count__readCount(client)).toBeNull();

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });
});

// ---------------------------------------------------------------------------
// Mark unread
// ---------------------------------------------------------------------------

describe("handleMarkConversationUnread unread count", () => {
  test("increments before the API resolves", async () => {
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: false,
      latestAssistantMessageAt: 1234,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    const d = use_conversation_actions_unread_count__deferred();
    use_conversation_actions_unread_count__unreadImpl = () => d.promise;

    await act(async () => {
      result.current.handleMarkConversationUnread(conv);
    });

    expect(use_conversation_actions_unread_count__readCount(client)).toBe(5);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("reverts the increment when the API rejects", async () => {
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: false,
      latestAssistantMessageAt: 1234,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    use_conversation_actions_unread_count__unreadImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleMarkConversationUnread(conv);
    });

    await waitFor(() => {
      expect(use_conversation_actions_unread_count__readCount(client)).toBe(4);
    });
  });

  test("does not increment for a row that cannot contribute to the count", async () => {
    const conv = use_conversation_actions_unread_count__makeConversation({
      hasUnseenLatestAssistantMessage: false,
      latestAssistantMessageAt: 1234,
      archivedAt: 5678,
    });
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: [conv],
        unreadCount: 4,
      },
    );

    const d = use_conversation_actions_unread_count__deferred();
    use_conversation_actions_unread_count__unreadImpl = () => d.promise;

    await act(async () => {
      result.current.handleMarkConversationUnread(conv);
    });

    expect(use_conversation_actions_unread_count__readCount(client)).toBe(4);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });
});

// ---------------------------------------------------------------------------
// Mark all read in group
// ---------------------------------------------------------------------------

describe("handleMarkAllReadInGroup unread count", () => {
  test("decrements once per contributing row", async () => {
    const rows = [
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "a",
        hasUnseenLatestAssistantMessage: true,
      }),
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "b",
        hasUnseenLatestAssistantMessage: true,
      }),
      // Archived: unread, but excluded from the badge.
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "c",
        hasUnseenLatestAssistantMessage: true,
        archivedAt: 1234,
      }),
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "d",
        hasUnseenLatestAssistantMessage: false,
      }),
    ];
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: rows,
        unreadCount: 6,
      },
    );

    await act(async () => {
      await result.current.handleMarkAllReadInGroup(rows);
    });

    // Only "a" and "b" contributed, so the count drops by exactly 2.
    await waitFor(() => {
      expect(use_conversation_actions_unread_count__readCount(client)).toBe(4);
    });
  });

  test("restores the decrement for rows the bulk write failed", async () => {
    const rows = [
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "a",
        hasUnseenLatestAssistantMessage: true,
      }),
      use_conversation_actions_unread_count__makeConversation({
        conversationId: "b",
        hasUnseenLatestAssistantMessage: true,
      }),
    ];
    const { result, client } = use_conversation_actions_unread_count__setupHook(
      {
        conversations: rows,
        unreadCount: 6,
      },
    );

    use_conversation_actions_unread_count__seenBulkImpl = async () => ({
      data: undefined,
      error: { message: "boom" },
      response: { ok: false, status: 500 },
    });

    await act(async () => {
      await result.current.handleMarkAllReadInGroup(rows);
    });

    // Every row rolled back, so the count returns to its starting value.
    await waitFor(() => {
      expect(use_conversation_actions_unread_count__readCount(client)).toBe(6);
    });
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-actions-placement.test.tsx
/**
 * Tests for pin/unpin as a *placement*: the section caches, not the fields.
 *
 * Every sidebar section fetches its own rows through a server filter
 * (LUM-2443), so a section's membership is the contents of its cache entry
 * rather than something the client derives. Two invariants follow, and these
 * are what the assertions are shaped around:
 *
 * 1. A conversation appears in exactly one section, never twice. Counting
 *    use_conversation_actions_placement__copies across every seeded section is the only assertion that catches a
 *    row which reaches its destination without leaving its origin; "Pinned
 *    contains the row" holds either way.
 * 2. The move lands before the request resolves. A placement that waits on the
 *    network shows the row in two sections for the length of the round trip,
 *    since each section corrects itself on its own refetch.
 */

type ReorderImpl = (opts: unknown) => Promise<{
  data: undefined;
  response: { ok: boolean };
}>;

let use_conversation_actions_placement__reorderImpl: ReorderImpl =
  async () => ({
    data: undefined,
    response: { ok: true },
  });

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsReorderPost: (opts: unknown) =>
    use_conversation_actions_placement__reorderImpl(opts),
}));

mock.module("@/utils/haptics", () => ({
  haptic: { medium: () => {}, light: () => {} },
}));

const { useConversationActions } =
  await import("@/domains/chat/hooks/use-conversation-actions");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const use_conversation_actions_placement__ASSISTANT_ID = "asst-1";
const use_conversation_actions_placement__PINNED: ConversationListFilter = {
  groupId: "system:pinned",
};
const use_conversation_actions_placement__SLACK: ConversationListFilter = {
  groupId: "system:all",
  originChannel: "slack",
};

const use_conversation_actions_placement__SLACK_ROW: Conversation = {
  conversationId: "c1",
  originChannel: "slack",
  lastMessageAt: 1_000,
};

function use_conversation_actions_placement__setup(
  sections: Array<[ConversationListFilter, Conversation[]]>,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData<ConversationListPage>(
    conversationListQueryKey(use_conversation_actions_placement__ASSISTANT_ID),
    listPage([use_conversation_actions_placement__SLACK_ROW]),
  );
  for (const [filter, rows] of sections) {
    client.setQueryData(
      conversationListQueryKey(
        use_conversation_actions_placement__ASSISTANT_ID,
        filter,
      ),
      listPage(rows),
    );
  }

  const { result } = renderHook(
    () =>
      useConversationActions({
        assistantId: use_conversation_actions_placement__ASSISTANT_ID,
        activeConversationId: null,
        conversations: [use_conversation_actions_placement__SLACK_ROW],
        switchConversation: () => {},
        startNewConversation: () => {},
        prePinGroupIdsRef: { current: new Map() },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );

  return { result, client };
}

function use_conversation_actions_placement__idsIn(
  client: QueryClient,
  filter: ConversationListFilter,
): string[] {
  return (
    client
      .getQueryData<ConversationListPage>(
        conversationListQueryKey(
          use_conversation_actions_placement__ASSISTANT_ID,
          filter,
        ),
      )
      ?.conversations.map((c) => c.conversationId) ?? []
  );
}

function use_conversation_actions_placement__copies(
  client: QueryClient,
  conversationId: string,
): number {
  return [
    use_conversation_actions_placement__PINNED,
    use_conversation_actions_placement__SLACK,
  ].reduce(
    (total, filter) =>
      total +
      use_conversation_actions_placement__idsIn(client, filter).filter(
        (id) => id === conversationId,
      ).length,
    0,
  );
}

function use_conversation_actions_placement__deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  use_conversation_actions_placement__reorderImpl = async () => ({
    data: undefined,
    response: { ok: true },
  });
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("pin/unpin placement", () => {
  test("pinning moves the row before the request resolves", async () => {
    const pending = use_conversation_actions_placement__deferred<{
      data: undefined;
      response: { ok: boolean };
    }>();
    use_conversation_actions_placement__reorderImpl = () => pending.promise;
    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);

    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });

    // Still in flight: this is the whole point, the sidebar must already be
    // correct rather than correct-once-two-refetches-land.
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual(["c1"]);
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__SLACK,
      ),
    ).toEqual([]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);

    await act(async () => {
      pending.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("a failed pin puts the row back in the section it left", async () => {
    use_conversation_actions_placement__reorderImpl = async () => {
      throw new Error("nope");
    };
    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);

    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });

    await waitFor(() => {
      expect(
        use_conversation_actions_placement__idsIn(
          client,
          use_conversation_actions_placement__SLACK,
        ),
      ).toEqual(["c1"]);
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual([]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);
  });

  test("a failed move leaves a newer move of the same row alone", async () => {
    /* Two moves of one conversation overlap whenever the second starts before
       the first settles, and both write the same fields. A rollback that fires
       regardless of what happened since would put the row back where it sat
       before the *older* move, discarding a placement the user made later. */
    const first = use_conversation_actions_placement__deferred<{
      data: undefined;
      response: { ok: boolean };
    }>();
    let call = 0;
    use_conversation_actions_placement__reorderImpl = () => {
      call += 1;
      return call === 1
        ? first.promise
        : Promise.resolve({ data: undefined, response: { ok: true } });
    };

    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);

    // Move A: pin. Still in flight.
    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual(["c1"]);

    // Move B: unpin the row A just placed, before A has settled.
    const pinnedRow: Conversation = {
      ...use_conversation_actions_placement__SLACK_ROW,
      isPinned: true,
      groupId: "system:pinned",
    };
    await act(async () => {
      result.current.handleTogglePinConversation(pinnedRow);
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__SLACK,
      ),
    ).toEqual(["c1"]);

    // A now fails. Its rollback would restore the pre-A state, which is the
    // placement B has already replaced.
    await act(async () => {
      first.reject(new Error("nope"));
      await first.promise.catch(() => {});
    });

    await waitFor(() => {
      expect(
        use_conversation_actions_placement__idsIn(
          client,
          use_conversation_actions_placement__SLACK,
        ),
      ).toEqual(["c1"]);
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual([]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);
  });

  test("a settled move does not free its ownership claim for reuse", async () => {
    /* A owns a token, B takes a newer one and settles first. If the next
       token were derived from what the conversation currently holds rather
       than from a counter that only increases, C would reissue A's token and
       A's failure would then pass its ownership check against C's write. */
    const a = use_conversation_actions_placement__deferred<{
      data: undefined;
      response: { ok: boolean };
    }>();
    let call = 0;
    use_conversation_actions_placement__reorderImpl = () => {
      call += 1;
      return call === 1
        ? a.promise
        : Promise.resolve({ data: undefined, response: { ok: true } });
    };

    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);

    // A: pin, left in flight.
    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });
    const pinnedRow: Conversation = {
      ...use_conversation_actions_placement__SLACK_ROW,
      isPinned: true,
      groupId: "system:pinned",
    };

    // B: unpin, settles immediately and releases the conversation's entry.
    await act(async () => {
      result.current.handleTogglePinConversation(pinnedRow);
    });
    await waitFor(() => {
      expect(
        use_conversation_actions_placement__idsIn(
          client,
          use_conversation_actions_placement__SLACK,
        ),
      ).toEqual(["c1"]);
    });

    // C: pin again, on a freshly empty entry.
    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual(["c1"]);

    // A finally fails. It must not undo C.
    await act(async () => {
      a.reject(new Error("nope"));
      await a.promise.catch(() => {});
    });

    await waitFor(() => {
      expect(
        use_conversation_actions_placement__idsIn(
          client,
          use_conversation_actions_placement__PINNED,
        ),
      ).toEqual(["c1"]);
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__SLACK,
      ),
    ).toEqual([]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);
  });

  test("an older move does not refetch while a newer one is in flight", async () => {
    /* A refetch started by a superseded move brings back server state the
       newer move has not been applied to yet, and it lands on top of the
       newer optimistic write: the cancel that guards an optimistic write runs
       when that write is made, so it cannot reach a request started later. */
    const b = use_conversation_actions_placement__deferred<{
      data: undefined;
      response: { ok: boolean };
    }>();
    let call = 0;
    use_conversation_actions_placement__reorderImpl = () => {
      call += 1;
      return call === 1
        ? Promise.resolve({ data: undefined, response: { ok: true } })
        : b.promise;
    };

    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);
    const pinnedKey = conversationListQueryKey(
      use_conversation_actions_placement__ASSISTANT_ID,
      use_conversation_actions_placement__PINNED,
    );

    // A: pin. Its request resolves, but B starts before A settles.
    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
      result.current.handleTogglePinConversation({
        ...use_conversation_actions_placement__SLACK_ROW,
        isPinned: true,
        groupId: "system:pinned",
      });
    });

    // A has settled and B is still pending: nothing is invalidated yet,
    // because only the latest placement reconciles.
    expect(client.getQueryState(pinnedKey)?.isInvalidated).toBe(false);

    await act(async () => {
      b.resolve({ data: undefined, response: { ok: true } });
      await b.promise;
    });

    // Once B settles it reconciles, covering the sections A touched too.
    await waitFor(() => {
      expect(client.getQueryState(pinnedKey)?.isInvalidated).toBe(true);
    });
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__SLACK,
      ),
    ).toEqual(["c1"]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);
  });

  test("unpinning returns the row to its channel section", async () => {
    const pinnedRow: Conversation = {
      ...use_conversation_actions_placement__SLACK_ROW,
      isPinned: true,
      groupId: "system:pinned",
    };
    const { result, client } = use_conversation_actions_placement__setup([
      [use_conversation_actions_placement__SLACK, []],
      [use_conversation_actions_placement__PINNED, [pinnedRow]],
    ]);

    await act(async () => {
      result.current.handleTogglePinConversation(pinnedRow);
    });

    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__SLACK,
      ),
    ).toEqual(["c1"]);
    expect(
      use_conversation_actions_placement__idsIn(
        client,
        use_conversation_actions_placement__PINNED,
      ),
    ).toEqual([]);
    expect(use_conversation_actions_placement__copies(client, "c1")).toBe(1);
  });

  test("settling does not invalidate the foreground list", async () => {
    /* The foreground list drains every page serially, so invalidating it on
       a pin re-reads the whole sidebar to learn one row's group. Nothing
       about it is stale: the optimistic write already patched the row in
       place, and the sidebar still reads it to decide which sections exist. */
    const { result, client } = use_conversation_actions_placement__setup([
      [
        use_conversation_actions_placement__SLACK,
        [use_conversation_actions_placement__SLACK_ROW],
      ],
      [use_conversation_actions_placement__PINNED, []],
    ]);

    await act(async () => {
      result.current.handleTogglePinConversation(
        use_conversation_actions_placement__SLACK_ROW,
      );
    });

    await waitFor(() => {
      expect(
        client.getQueryState(
          conversationListQueryKey(
            use_conversation_actions_placement__ASSISTANT_ID,
            use_conversation_actions_placement__PINNED,
          ),
        )?.isInvalidated,
      ).toBe(true);
    });
    expect(
      client.getQueryState(
        conversationListQueryKey(
          use_conversation_actions_placement__ASSISTANT_ID,
        ),
      )?.isInvalidated,
    ).toBe(false);
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-actions-delete.test.tsx
/**
 * Tests for the optimistic delete path in `useConversationActions`.
 *
 * Delete uses the same TanStack-recommended `useMutation` lifecycle as
 * archive: optimistic `removeConversation` in `onMutate`, restore the
 * caches that held the row in `onError`, and invalidate in `onSettled`.
 */

type DeleteImpl = (opts: {
  path: { assistant_id: string; id: string };
  throwOnError: boolean;
}) => Promise<{ data: undefined; response: { ok: boolean } }>;

let use_conversation_actions_delete__deleteImpl: DeleteImpl = async () => ({
  data: undefined,
  response: { ok: true },
});

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsByIdDelete: (opts: {
    path: { assistant_id: string; id: string };
    throwOnError: boolean;
  }) => use_conversation_actions_delete__deleteImpl(opts),
}));

mock.module("@/utils/haptics", () => ({
  haptic: { medium: () => {}, light: () => {} },
}));

const { useConversationActions } =
  await import("@/domains/chat/hooks/use-conversation-actions");

const use_conversation_actions_delete__ASSISTANT_ID = "asst-1";

function use_conversation_actions_delete__makeConversation(
  overrides: Partial<Conversation> = {},
): Conversation {
  return { conversationId: "conv-1", ...overrides };
}

function use_conversation_actions_delete__seedClient(
  conversations: Conversation[],
): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
    listPage(conversations),
  );
  return client;
}

function use_conversation_actions_delete__setupHook(opts: {
  conversations: Conversation[];
  activeConversationId?: string | null;
}) {
  const client = use_conversation_actions_delete__seedClient(
    opts.conversations,
  );
  const switchCalls: string[] = [];
  const startNewCalls: number[] = [];

  const { result } = renderHook(
    () =>
      useConversationActions({
        assistantId: use_conversation_actions_delete__ASSISTANT_ID,
        activeConversationId: opts.activeConversationId ?? null,
        conversations: opts.conversations,
        switchConversation: (conversationId: string) => {
          switchCalls.push(conversationId);
        },
        startNewConversation: () => {
          startNewCalls.push(Date.now());
        },
        prePinGroupIdsRef: { current: new Map() },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );

  return {
    result,
    client,
    switchCalls,
    startNewCalls,
  };
}

function use_conversation_actions_delete__readList(
  client: QueryClient,
): Conversation[] {
  return (
    client.getQueryData<ConversationListPage>(
      conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
    )?.conversations ?? []
  );
}

function use_conversation_actions_delete__deferred<
  T = { data: undefined; response: { ok: boolean } },
>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  use_conversation_actions_delete__deleteImpl = async () => ({
    data: undefined,
    response: { ok: true },
  });
});

afterEach(() => {
  cleanup();
});

describe("handleDeleteConversation — optimistic update", () => {
  test("removes the row from the list cache before the API resolves", async () => {
    const conv = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-1",
    });
    const other = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-2",
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [conv, other],
    });

    const d = use_conversation_actions_delete__deferred();
    use_conversation_actions_delete__deleteImpl = () => d.promise;

    await act(async () => {
      result.current.handleDeleteConversation(conv);
    });

    expect(
      use_conversation_actions_delete__readList(client).map(
        (c) => c.conversationId,
      ),
    ).toEqual(["conv-2"]);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("switches to the next foreground conversation before the API resolves", async () => {
    const deleted = use_conversation_actions_delete__makeConversation({
      conversationId: "active",
    });
    const next = use_conversation_actions_delete__makeConversation({
      conversationId: "next",
    });
    const { result, switchCalls } = use_conversation_actions_delete__setupHook({
      conversations: [deleted, next],
      activeConversationId: "active",
    });

    const d = use_conversation_actions_delete__deferred();
    use_conversation_actions_delete__deleteImpl = () => d.promise;

    await act(async () => {
      result.current.handleDeleteConversation(deleted);
    });

    expect(switchCalls).toEqual(["next"]);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("starts a new conversation when the deleted row was the last one", async () => {
    const deleted = use_conversation_actions_delete__makeConversation({
      conversationId: "active",
    });
    const { result, startNewCalls } =
      use_conversation_actions_delete__setupHook({
        conversations: [deleted],
        activeConversationId: "active",
      });

    await act(async () => {
      result.current.handleDeleteConversation(deleted);
    });

    expect(startNewCalls).toHaveLength(1);
  });

  test("does not switch when deleting a non-active conversation", async () => {
    const deleted = use_conversation_actions_delete__makeConversation({
      conversationId: "other",
    });
    const active = use_conversation_actions_delete__makeConversation({
      conversationId: "active",
    });
    const { result, switchCalls, startNewCalls } =
      use_conversation_actions_delete__setupHook({
        conversations: [active, deleted],
        activeConversationId: "active",
      });

    await act(async () => {
      result.current.handleDeleteConversation(deleted);
    });

    expect(switchCalls).toEqual([]);
    expect(startNewCalls).toHaveLength(0);
  });

  test("rolls the row back into the list when the API rejects", async () => {
    const conv = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [conv],
    });

    use_conversation_actions_delete__deleteImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleDeleteConversation(conv);
    });

    await waitFor(() => {
      expect(
        use_conversation_actions_delete__readList(client).map(
          (c) => c.conversationId,
        ),
      ).toEqual(["conv-1"]);
    });
  });

  test("invalidates conversation caches on success", async () => {
    const conv = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [conv],
    });

    const beforeState = client.getQueryState(
      conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
    );
    expect(beforeState?.isInvalidated).toBe(false);

    await act(async () => {
      result.current.handleDeleteConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("invalidates conversation caches even on error", async () => {
    const conv = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-1",
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [conv],
    });

    use_conversation_actions_delete__deleteImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleDeleteConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("does not delete unresolved draft conversations", async () => {
    const draft = use_conversation_actions_delete__makeConversation({
      conversationId: "draft-123",
      draft: true,
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [draft],
    });

    let requestedId: string | undefined;
    use_conversation_actions_delete__deleteImpl = async (opts) => {
      requestedId = opts.path.id;
      return { data: undefined, response: { ok: true } };
    };

    await act(async () => {
      result.current.handleDeleteConversation(draft);
    });

    expect(requestedId).toBeUndefined();
    expect(
      use_conversation_actions_delete__readList(client).map(
        (c) => c.conversationId,
      ),
    ).toEqual(["draft-123"]);
  });

  test("failed delete restores only the deleted row", async () => {
    const deleted = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-1",
    });
    const other = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-2",
    });
    const { result, client } = use_conversation_actions_delete__setupHook({
      conversations: [deleted, other],
    });

    const d = use_conversation_actions_delete__deferred();
    use_conversation_actions_delete__deleteImpl = () => d.promise;

    await act(async () => {
      result.current.handleDeleteConversation(deleted);
    });
    expect(
      use_conversation_actions_delete__readList(client).map(
        (c) => c.conversationId,
      ),
    ).toEqual(["conv-2"]);

    client.setQueryData(
      conversationListQueryKey(use_conversation_actions_delete__ASSISTANT_ID),
      listPage([{ ...other, archivedAt: 1234 }]),
    );

    await act(async () => {
      d.reject(new Error("network failure"));
    });

    await waitFor(() => {
      const list = use_conversation_actions_delete__readList(client);
      expect(list.map((c) => c.conversationId)).toEqual(["conv-1", "conv-2"]);
      expect(list.find((c) => c.conversationId === "conv-2")?.archivedAt).toBe(
        1234,
      );
    });
  });

  test("calls DELETE /conversations/:id with the conversation id", async () => {
    const conv = use_conversation_actions_delete__makeConversation({
      conversationId: "conv-xyz",
    });
    const { result } = use_conversation_actions_delete__setupHook({
      conversations: [conv],
    });

    let requestedId: string | undefined;
    use_conversation_actions_delete__deleteImpl = async (opts) => {
      requestedId = opts.path.id;
      return { data: undefined, response: { ok: true } };
    };

    await act(async () => {
      result.current.handleDeleteConversation(conv);
    });

    await waitFor(() => {
      expect(requestedId).toBe("conv-xyz");
    });
  });
});

// merged from clients/web/src/domains/intelligence/components/superpowers/superpowers-tab-search-sync.test.tsx
/**
 * Tests for the My Superpowers tab's search ↔ URL (`?q=`) synchronization —
 * the two-way sync direction, not the list rendering:
 *
 * - typing debounces into `?q=` exactly once per settled value,
 * - an external `?q=` change WITHOUT a remount (re-clicking the nav link to
 *   clear the query, back/forward, in-app filtered links) wins over the
 *   local input instead of being debounce-bounced back to the stale local
 *   value.
 *
 * The generated SDK is mocked with empty payloads (the queries only need to
 * settle); the identity store's version stays null, so the plugin surface is
 * gated off and the plugin queries never fire. The tab is mounted with
 * sibling probe/controls components on the same route so URL changes never
 * remount it. Mounted via `@testing-library/react` (happy-dom — see
 * `clients/web/test-setup.ts`).
 */

const superpowers_tab_search_sync__ASSISTANT_ID = "asst-1";
const superpowers_tab_search_sync__okResponse = {
  response: new Response(),
  error: undefined,
};

/** Mirrors `superpowers_tab_search_sync__SEARCH_DEBOUNCE_MS` in `superpowers-tab.tsx` (not exported). */
const superpowers_tab_search_sync__SEARCH_DEBOUNCE_MS = 300;

const superpowers_tab_search_sync__sdkActual =
  await import("@/generated/daemon/sdk.gen");
mock.module("@/generated/daemon/sdk.gen", () => ({
  ...superpowers_tab_search_sync__sdkActual,
  skillsGet: mock(async () => ({
    data: { skills: [] } as SkillsGetResponse,
    ...superpowers_tab_search_sync__okResponse,
  })),
  skillsCategoriesGet: mock(async () => ({
    data: { categories: [] } as SkillsCategoriesGetResponse,
    ...superpowers_tab_search_sync__okResponse,
  })),
}));

const { SuperpowersTab } =
  await import("../../domains/intelligence/components/superpowers/superpowers-tab");

/** Every distinct `location.search` the router passed through, in order. */
const superpowers_tab_search_sync__searchLog: string[] = [];

function superpowers_tab_search_sync__UrlProbe() {
  const location = useLocation();
  useEffect(() => {
    superpowers_tab_search_sync__searchLog.push(location.search);
  }, [location.search]);
  return <div data-testid="url">{location.search}</div>;
}

/**
 * Simulates `?q=` changing from OUTSIDE the tab while it stays mounted —
 * the same route transition a nav-link re-click or an in-app filtered link
 * produces.
 */
function superpowers_tab_search_sync__ExternalControls() {
  const [, setSearchParams] = useSearchParams();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          setSearchParams(new URLSearchParams(), { replace: true })
        }
      >
        external-clear
      </button>
      <button
        type="button"
        onClick={() =>
          setSearchParams(new URLSearchParams([["q", "zeta"]]), {
            replace: true,
          })
        }
      >
        external-set
      </button>
    </>
  );
}

async function renderTab(initialSearch = ""): Promise<HTMLInputElement> {
  // Async act so the mocked queries' immediate resolutions flush in-act.
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[`/assistant/superpowers${initialSearch}`]}>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: 0 } },
            })
          }
        >
          <Routes>
            <Route
              path="/assistant/superpowers"
              element={
                <>
                  <SuperpowersTab
                    assistantId={superpowers_tab_search_sync__ASSISTANT_ID}
                  />
                  <superpowers_tab_search_sync__UrlProbe />
                  <superpowers_tab_search_sync__ExternalControls />
                </>
              }
            />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  return screen.getByLabelText("Search superpowers") as HTMLInputElement;
}

/** Lets a full debounce window elapse so a wrong-direction write would land. */
async function settleDebounce() {
  await act(async () => {
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        superpowers_tab_search_sync__SEARCH_DEBOUNCE_MS + 150,
      ),
    );
  });
  // A debounced URL write re-keys the skills query as the act above exits;
  // the new fetch's resolution notifies subscribers through react-query's
  // `setTimeout(0)` — absorb that macrotask inside act as well.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

/** `fireEvent` here is raw DOM dispatch — act-wrap so updates flush in-act. */
function superpowers_tab_search_sync__typeSearch(
  input: HTMLInputElement,
  value: string,
) {
  act(() => {
    fireEvent.change(input, { target: { value } });
  });
}

function superpowers_tab_search_sync__clickButton(label: string) {
  act(() => {
    fireEvent.click(screen.getByText(label));
  });
}

beforeEach(() => {
  superpowers_tab_search_sync__searchLog.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("SuperpowersTab search ↔ ?q= sync", () => {
  test("typing debounces into the URL exactly once", async () => {
    const input = await renderTab();

    superpowers_tab_search_sync__typeSearch(input, "focus");

    // Local state updates immediately; the URL only after the debounce.
    expect(input.value).toBe("focus");
    expect(screen.getByTestId("url").textContent).toBe("");

    await settleDebounce();

    expect(screen.getByTestId("url").textContent).toBe("?q=focus");
    expect(
      superpowers_tab_search_sync__searchLog.filter((s) => s.includes("q=")),
    ).toEqual(["?q=focus"]);
  });

  test("externally clearing ?q= resets the input instead of bouncing the URL", async () => {
    const input = await renderTab();

    superpowers_tab_search_sync__typeSearch(input, "focus");
    await settleDebounce();
    expect(screen.getByTestId("url").textContent).toBe("?q=focus");

    // Nav-link re-click: same route, query string dropped, no remount. The
    // adoption effect runs within the click's act flush.
    superpowers_tab_search_sync__clickButton("external-clear");
    expect(input.value).toBe("");

    // The stale debounced value must not resurrect `?q=focus`.
    await settleDebounce();
    expect(screen.getByTestId("url").textContent).toBe("");
    expect(input.value).toBe("");
  });

  test("an external ?q= value replaces the current input", async () => {
    const input = await renderTab("?q=alpha");
    expect(input.value).toBe("alpha");

    superpowers_tab_search_sync__clickButton("external-set");
    expect(input.value).toBe("zeta");

    // The adopted value must stick — no bounce back to "alpha".
    await settleDebounce();
    expect(screen.getByTestId("url").textContent).toBe("?q=zeta");
    expect(input.value).toBe("zeta");
  });
});
