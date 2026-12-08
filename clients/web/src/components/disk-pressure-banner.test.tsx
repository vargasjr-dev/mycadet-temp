import { afterEach, describe, expect, mock, test } from "bun:test";

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";

import type { DiskPressureStatus } from "@mycadet/assistant-api";

const { DiskPressureBanner } =
  await import("@/components/disk-pressure-banner");

afterEach(() => {
  cleanup();
});

const warningStatus: DiskPressureStatus = {
  enabled: true,
  state: "warning",
  locked: false,
  acknowledged: false,
  overrideActive: false,
  effectivelyLocked: false,
  lockId: null,
  usagePercent: 85,
  thresholdPercent: 90,
  path: "/workspace",
  lastCheckedAt: null,
  blockedCapabilities: [],
  error: null,
};

describe("DiskPressureBanner warning variant", () => {
  test("renders the storage-low copy and CTA labels", () => {
    const onReviewWorkspaceData = mock(() => {});

    render(
      <DiskPressureBanner
        status={warningStatus}
        mode="warning"
        onAcknowledge={() => {}}
        onReviewWorkspaceData={onReviewWorkspaceData}
      />,
    );

    expect(screen.getByText("Your storage is almost full")).toBeTruthy();
    expect(
      screen.getByText(
        "Free up space or add more storage to avoid interruptions.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage Storage" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upgrade" })).toBeTruthy();
  });

  test("renders the Upgrade action on the warning banner", () => {
    render(
      <DiskPressureBanner
        status={warningStatus}
        mode="warning"
        onAcknowledge={() => {}}
        onReviewWorkspaceData={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Upgrade" })).toBeTruthy();
  });
});

test("Review opens the critical storage dialog and Acknowledge acknowledges it", async () => {
  const onAcknowledge = mock(() => {});
  render(
    <DiskPressureBanner
      status={{ ...warningStatus, usagePercent: 98 }}
      mode="acknowledgement-required"
      onAcknowledge={onAcknowledge}
    />,
  );

  const banner = screen.getByTestId("disk-pressure-banner");
  expect(within(banner).getByText("98%")).toBeTruthy();
  expect(
    within(banner).queryByText(
      "Your assistant will enter a locked state if it runs out of storage.",
    ),
  ).toBeNull();
  fireEvent.click(within(banner).getByRole("button", { name: "Review" }));

  const dialog = await screen.findByRole("dialog", {
    name: "Storage is critically low",
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Acknowledge" }));
  expect(onAcknowledge).toHaveBeenCalledTimes(1);
});
