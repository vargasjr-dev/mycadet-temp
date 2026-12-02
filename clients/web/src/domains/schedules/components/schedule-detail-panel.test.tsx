/**
 * Tests for the schedule detail panel.
 *
 * Model-profile field:
 *  - a schedule shows the profile it is pinned to, by display label;
 *  - changing it PATCHes that one schedule with the chosen profile key;
 *  - the picker offers no "Default" option, because writing null re-snapshots
 *    the current default rather than unpinning;
 *  - a workflow-mode schedule presents no governing pin, since a workflow's
 *    own steps resolve their models independently of the schedule's.
 *
 * Spending-limit field (execute- and workflow-mode schedules only):
 *  - shows the limit, or that there is none;
 *  - entering an amount PATCHes it, emptying the field removes it, and an
 *    amount below the minimum is refused without a PATCH;
 *  - while the schedule is off and has a limit, a note explains that going
 *    over the limit pauses it and how to resume.
 *
 * Plugin-sourced treatment: sourced schedules hide the Delete affordance and
 * show plugin attribution in its place; user-created schedules keep the Delete
 * button. An off schedule states why alongside that attribution. Run now is
 * withheld from a plugin-sourced schedule that is turned off, since the daemon
 * refuses to run one whose plugin is disabled.
 *
 * Pending one-shots show a labeled Cancel reminder action that POSTs
 * `/schedules/:id/cancel`. Recurring, past, firing, and plugin-sourced
 * rows do not.
 *
 * The generated daemon SDK is mocked so the config and runs queries resolve
 * without a daemon.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { MemoryRouter } from "react-router";

import * as daemonSdk from "@/generated/daemon/sdk.gen";

import { makeSchedule } from "./schedule-test-fixtures";

const CONFIG = {
  llm: {
    profiles: {
      quality: {
        label: "Quality",
        provider: "anthropic",
        model: "claude-opus-5",
      },
      thrifty: {
        label: "Thrifty",
        provider: "anthropic",
        model: "claude-haiku-5",
      },
    },
    profileOrder: ["quality", "thrifty"],
    activeProfile: "quality",
    callSites: {},
  },
};

const CATALOG = {
  domains: [{ id: "agentLoop", displayName: "Agent Loop" }],
  callSites: [
    {
      id: "mainAgent",
      displayName: "Main Agent",
      description: "The primary chat agent.",
      domain: "agentLoop",
      defaultProfile: "quality",
    },
  ],
};

let patchCalls: Array<{ id: string; body: unknown }> = [];
let patchFails = false;
let cancelCalls: string[] = [];
let cancelFails = false;

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...daemonSdk,
  configGet: mock(async () => ({ data: CONFIG })),
  configLlmCallsitesGet: mock(async () => ({ data: CATALOG })),
  // The model-profile picker reads the effective catalog from the daemon
  // (the summaries arrive in presentation order), not the raw config map.
  inferenceProfilesGet: mock(async () => ({
    data: {
      profiles: Object.entries(CONFIG.llm.profiles).map(([name, p]) => ({
        name,
        label: p.label ?? null,
        provider: p.provider ?? null,
        model: p.model ?? null,
        status: "active",
        source: "user",
        availability: null,
      })),
    },
  })),
  schedulesByIdRunsGet: mock(async () => ({
    data: { runs: [], nextCursor: null },
    response: { ok: true, status: 200 },
  })),
  schedulesByIdPatch: mock(
    async (options?: { path?: { id?: string }; body?: unknown }) => {
      patchCalls.push({ id: options?.path?.id ?? "", body: options?.body });
      return patchFails
        ? { response: { ok: false, status: 500 }, error: undefined }
        : { response: { ok: true, status: 200 }, data: {} };
    },
  ),
  schedulesByIdCancelPost: mock(
    async (options?: { path?: { id?: string } }) => {
      cancelCalls.push(options?.path?.id ?? "");
      return cancelFails
        ? { response: { ok: false, status: 500 }, error: undefined }
        : { response: { ok: true, status: 200 }, data: { schedules: [] } };
    },
  ),
}));

const { ScheduleDetailPanel } = await import("./schedule-detail-panel");

type PanelSchedule = Parameters<typeof ScheduleDetailPanel>[0]["schedule"];

const BASE_SCHEDULE = {
  id: "sched-1",
  name: "Morning digest",
  description: "Morning digest",
  enabled: true,
  syntax: "cron",
  expression: "0 9 * * *",
  cronExpression: "0 9 * * *",
  cadenceDescription: "Every day at 9:00",
  timezone: null,
  message: "digest",
  script: null,
  mode: "execute",
  nextRunAt: 1_700_000_000_000,
  lastRunAt: null,
  lastStatus: null,
  isOneShot: false,
  inferenceProfile: "thrifty",
} as unknown as PanelSchedule;

function Wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return createElement(
    QueryClientProvider,
    { client },
    createElement(MemoryRouter, null, children),
  );
}

function renderPanel(
  schedule: PanelSchedule,
  isPast = false,
  onDeleted: () => void = () => {},
) {
  return render(
    <Wrapper>
      <ScheduleDetailPanel
        schedule={schedule}
        assistantId="asst-1"
        usage={{ status: "loading" }}
        isPast={isPast}
        onClose={() => {}}
        onDeleted={onDeleted}
      />
    </Wrapper>,
  );
}

function profileTrigger(): HTMLElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLElement>('button[role="combobox"]'),
  ).find((trigger) => trigger.getAttribute("aria-label") === "Model profile");
}

function renderedText(): string {
  return document.body.textContent ?? "";
}

beforeEach(() => {
  patchCalls = [];
  patchFails = false;
  cancelCalls = [];
  cancelFails = false;
});

afterEach(() => {
  cleanup();
});

describe("ScheduleDetailPanel model profile", () => {
  test("shows the profile the schedule is pinned to", async () => {
    renderPanel(BASE_SCHEDULE);
    await waitFor(() => {
      expect(profileTrigger()?.textContent).toContain("Thrifty");
    });
    expect(renderedText()).toContain("Model profile");
  });

  test("offers no Default option, because null re-snapshots the default", async () => {
    renderPanel(BASE_SCHEDULE);
    await waitFor(() => {
      expect(profileTrigger()).toBeDefined();
    });

    fireEvent.click(profileTrigger()!);
    const optionLabels = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((option) => option.textContent?.trim());
    expect(optionLabels).toEqual(["Quality", "Thrifty"]);
  });

  /**
   * The picker is the one editable value in a list of read-only facts, so it
   * has to occupy a row the same height as theirs and put its value on their
   * right edge. That rests on the trigger claiming no fixed height and on the
   * negative margins cancelling its own padding; drop either and the row
   * silently grows taller than its neighbours again.
   */
  test("the picker takes no more room than the facts around it", async () => {
    renderPanel(BASE_SCHEDULE);
    await waitFor(() => {
      expect(profileTrigger()).toBeDefined();
    });

    const trigger = profileTrigger()!;
    expect(trigger.className).not.toContain("h-9");
    expect(trigger.className).toContain("py-1");

    const wrapper = trigger.closest('[data-slot="select"]');
    expect(wrapper?.className).toContain("-my-1");
    expect(wrapper?.className).toContain("-mr-2");
  });

  test("picking a profile patches that schedule with the chosen key", async () => {
    renderPanel(BASE_SCHEDULE);
    await waitFor(() => {
      expect(profileTrigger()).toBeDefined();
    });

    fireEvent.click(profileTrigger()!);
    const quality = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.trim() === "Quality");
    expect(quality).toBeDefined();
    fireEvent.click(quality!);

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]).toEqual({
      id: "sched-1",
      body: { inferenceProfile: "quality" },
    });
  });

  test("re-picking the profile already in force patches nothing", async () => {
    renderPanel(BASE_SCHEDULE);
    await waitFor(() => {
      expect(profileTrigger()).toBeDefined();
    });

    fireEvent.click(profileTrigger()!);
    const thrifty = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((option) => option.textContent?.trim() === "Thrifty");
    fireEvent.click(thrifty!);

    await waitFor(() => {
      expect(profileTrigger()?.textContent).toContain("Thrifty");
    });
    expect(patchCalls).toHaveLength(0);
  });

  test("a workflow schedule presents no pin it does not govern", async () => {
    renderPanel({ ...BASE_SCHEDULE, mode: "workflow" } as PanelSchedule);
    await waitFor(() => {
      expect(renderedText()).toContain("Not used for workflow runs");
    });
    expect(profileTrigger()).toBeUndefined();
    expect(renderedText()).toContain("Each step of a workflow picks its own");
    // The pinned profile is never named, so nothing implies it governs the run.
    expect(renderedText()).not.toContain("Thrifty");
  });

  test("a pin naming a deleted profile asks for a choice", async () => {
    renderPanel({
      ...BASE_SCHEDULE,
      inferenceProfile: "deleted-profile",
    } as PanelSchedule);
    await waitFor(() => {
      expect(profileTrigger()?.textContent).toContain("Choose a model");
    });
  });

  test("a one-shot that already fired shows its profile read-only", async () => {
    renderPanel(
      { ...BASE_SCHEDULE, isOneShot: true } as PanelSchedule,
      /* isPast */ true,
    );
    await waitFor(() => {
      expect(renderedText()).toContain("Thrifty");
    });
    expect(profileTrigger()).toBeUndefined();
  });
});

describe("ScheduleDetailPanel plugin-sourced treatment", () => {
  // The header Delete is icon-only, so it is addressed by accessible name.
  test("user-created schedules keep the Delete button", async () => {
    const { getByLabelText, queryByText } = renderPanel(makeSchedule());

    await waitFor(() => {
      expect(getByLabelText("Delete")).toBeTruthy();
    });
    expect(queryByText(/Managed by plugin/)).toBeNull();
  });

  test("plugin-sourced schedules hide Delete and show plugin attribution", async () => {
    const { getByText, queryByLabelText } = renderPanel(
      makeSchedule({ sourceKey: "plugin:gmail/poll-inbox" }),
    );

    await waitFor(() => {
      expect(getByText("Managed by plugin gmail")).toBeTruthy();
    });
    expect(queryByLabelText("Delete")).toBeNull();
  });

  // The armed case is the sibling test above: it matches the attribution
  // exactly, so a reason appended to it would fail there.
  test("an off plugin schedule says why alongside the attribution", async () => {
    const { getByText } = renderPanel(
      makeSchedule({
        sourceKey: "plugin:gmail/poll-inbox",
        enabled: false,
        disarmReason: "declaration_removed",
      }),
    );

    await waitFor(() => {
      expect(
        getByText("Managed by plugin gmail · off, removed from plugin"),
      ).toBeTruthy();
    });
  });
});

describe("ScheduleDetailPanel Run now availability", () => {
  const scriptSchedule = (overrides: Parameters<typeof makeSchedule>[0]) =>
    makeSchedule({ mode: "script", script: "echo hi", ...overrides });

  test("a disabled plugin-sourced schedule cannot be run", async () => {
    const { getByRole, getByText } = renderPanel(
      scriptSchedule({
        sourceKey: "plugin:gmail/poll-inbox",
        enabled: false,
        userEnabled: false,
      }),
    );

    await waitFor(() => {
      expect(
        (getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });
    expect(getByText("Turn this schedule on to run it")).toBeTruthy();
  });

  test("an enabled plugin-sourced schedule can be run", async () => {
    const { getByRole, queryByText } = renderPanel(
      scriptSchedule({ sourceKey: "plugin:gmail/poll-inbox", enabled: true }),
    );

    await waitFor(() => {
      expect(
        (getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    expect(queryByText("Turn this schedule on to run it")).toBeNull();
  });

  test("a disabled user-created schedule can still be run", async () => {
    const { getByRole } = renderPanel(scriptSchedule({ enabled: false }));

    await waitFor(() => {
      expect(
        (getByRole("button", { name: "Run now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
  });
});

describe("ScheduleDetailPanel pending one-shot cancel", () => {
  const pendingOneShot = (overrides: Parameters<typeof makeSchedule>[0] = {}) =>
    makeSchedule({
      name: "Add members and partners to phone system",
      isOneShot: true,
      mode: "notify",
      expression: null,
      cronExpression: null,
      ...overrides,
    }) as PanelSchedule;

  test("a pending one-shot shows Cancel reminder", async () => {
    const { getByRole } = renderPanel(pendingOneShot());

    await waitFor(() => {
      expect(getByRole("button", { name: "Cancel reminder" })).toBeTruthy();
    });
  });

  test("a recurring schedule does not show Cancel reminder", async () => {
    const { queryByRole, getByLabelText } = renderPanel(makeSchedule());

    await waitFor(() => {
      expect(getByLabelText("Delete")).toBeTruthy();
    });
    expect(queryByRole("button", { name: "Cancel reminder" })).toBeNull();
  });

  test("a past one-shot does not show Cancel reminder", async () => {
    const { queryByRole } = renderPanel(
      pendingOneShot({ status: "fired" }),
      /* isPast */ true,
    );

    await waitFor(() => {
      expect(queryByRole("button", { name: "View usage" })).toBeTruthy();
    });
    expect(queryByRole("button", { name: "Cancel reminder" })).toBeNull();
  });

  test("a plugin-sourced one-shot does not show Cancel reminder", async () => {
    const { queryByRole, getByText } = renderPanel(
      pendingOneShot({ sourceKey: "plugin:gmail/poll-inbox" }),
    );

    await waitFor(() => {
      expect(getByText("Managed by plugin gmail")).toBeTruthy();
    });
    expect(queryByRole("button", { name: "Cancel reminder" })).toBeNull();
  });

  test("confirming cancel posts to the cancel endpoint and closes the panel", async () => {
    const onDeleted = mock(() => {});
    const { getByRole } = renderPanel(pendingOneShot(), false, onDeleted);

    fireEvent.click(getByRole("button", { name: "Cancel reminder" }));
    fireEvent.click(getByRole("button", { name: "Yes, cancel" }));

    await waitFor(() => {
      expect(cancelCalls).toEqual(["schedule-1"]);
    });
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });
});

describe("ScheduleDetailPanel spending limit", () => {
  /** An execute schedule like the others here, built without a cast. */
  function limitSchedule(
    overrides: Parameters<typeof makeSchedule>[0] = {},
  ): PanelSchedule {
    return makeSchedule({
      id: "sched-1",
      inferenceProfile: "thrifty",
      ...overrides,
    });
  }
  function limitButton(): HTMLElement | undefined {
    return Array.from(document.querySelectorAll<HTMLElement>("button")).find(
      (button) =>
        button.getAttribute("aria-label") === "Change the limit per run",
    );
  }

  function limitInput(): HTMLInputElement | null {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Limit per run"]',
    );
  }

  function enterLimit(text: string, key = "Enter") {
    fireEvent.click(limitButton()!);
    const input = limitInput()!;
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key });
  }

  test("a schedule without a limit says so", async () => {
    renderPanel(limitSchedule());
    await waitFor(() => {
      expect(limitButton()?.textContent).toContain("No limit");
    });
    expect(renderedText()).toContain("Limit per run");
  });

  test("a schedule with a limit shows it as currency", async () => {
    renderPanel(limitSchedule({ maxRunCostUsd: 1.5 }));
    await waitFor(() => {
      expect(limitButton()?.textContent).toContain("1.50");
    });
  });

  test("entering an amount patches that schedule with it", async () => {
    renderPanel(limitSchedule());
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });

    enterLimit("2.5");

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]).toEqual({
      id: "sched-1",
      body: { maxRunCostUsd: 2.5 },
    });
  });

  test("emptying the field removes the limit", async () => {
    renderPanel(limitSchedule({ maxRunCostUsd: 1.5 }));
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });

    enterLimit("");

    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0].body).toEqual({ maxRunCostUsd: null });
  });

  test("an amount below the minimum is refused and patches nothing", async () => {
    renderPanel(limitSchedule());
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });

    enterLimit("0.001");

    await waitFor(() => {
      expect(renderedText()).toContain("Enter an amount of at least $0.01");
    });
    expect(limitInput()).not.toBeNull();
    expect(patchCalls).toHaveLength(0);
  });

  test("Escape discards the edit", async () => {
    renderPanel(limitSchedule());
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });

    enterLimit("3", "Escape");

    await waitFor(() => {
      expect(limitInput()).toBeNull();
    });
    expect(patchCalls).toHaveLength(0);
  });

  test("re-entering the limit already in force patches nothing", async () => {
    renderPanel(limitSchedule({ maxRunCostUsd: 1.5 }));
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });

    enterLimit("1.5");

    await waitFor(() => {
      expect(limitInput()).toBeNull();
    });
    expect(patchCalls).toHaveLength(0);
  });

  test("a wake schedule shows its limit, since its woken turns are governed too", async () => {
    renderPanel(limitSchedule({ mode: "wake", maxRunCostUsd: 1 }));
    await waitFor(() => {
      expect(limitButton()?.textContent).toContain("1.00");
    });
  });

  test("a schedule whose runs the limit does not govern shows no limit", async () => {
    renderPanel(limitSchedule({ mode: "script" }));
    await waitFor(() => {
      expect(renderedText()).toContain("Details");
    });
    expect(renderedText()).not.toContain("Limit per run");
  });

  test("a workflow schedule shows its limit", async () => {
    renderPanel(limitSchedule({ mode: "workflow", maxRunCostUsd: 3 }));
    await waitFor(() => {
      expect(renderedText()).toContain("Limit per run");
    });
    expect(renderedText()).toContain("3.00");
  });

  test("a one-shot that already fired shows its limit read-only", async () => {
    renderPanel(
      limitSchedule({ isOneShot: true, maxRunCostUsd: 2 }),
      /* isPast */ true,
    );
    await waitFor(() => {
      expect(renderedText()).toContain("Limit per run");
    });
    expect(renderedText()).toContain("2.00");
    expect(limitButton()).toBeUndefined();
  });

  test("an off schedule with a limit explains how the limit pauses it", async () => {
    renderPanel(limitSchedule({ enabled: false, maxRunCostUsd: 1 }));
    await waitFor(() => {
      expect(renderedText()).toContain(
        "A run that goes over this limit is stopped",
      );
    });
  });

  test("the pause note stays hidden while the schedule is on or has no limit", async () => {
    renderPanel(limitSchedule({ maxRunCostUsd: 1 }));
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });
    expect(renderedText()).not.toContain("A run that goes over this limit");
    cleanup();

    renderPanel(limitSchedule({ enabled: false }));
    await waitFor(() => {
      expect(limitButton()).toBeDefined();
    });
    expect(renderedText()).not.toContain("A run that goes over this limit");
  });
});
