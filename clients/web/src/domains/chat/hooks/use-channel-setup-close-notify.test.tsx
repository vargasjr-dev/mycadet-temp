import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";

import type { ChannelSetupPayload } from "@/stores/viewer-store";

import * as closeNotifyModule from "@/domains/chat/channel-setup-close-notify";

let notifyCalls: ChannelSetupPayload[] = [];

mock.module("@/domains/chat/channel-setup-close-notify", () => ({
  ...closeNotifyModule,
  notifyChannelSetupClosed: (payload: ChannelSetupPayload) => {
    notifyCalls.push(payload);
    return Promise.resolve();
  },
}));

const { useChannelSetupCloseNotify } =
  await import("./use-channel-setup-close-notify");
const { useViewerStore } = await import("@/stores/viewer-store");

function Harness() {
  useChannelSetupCloseNotify();
  return null;
}

const PAYLOAD: ChannelSetupPayload = {
  channel: "slack",
  assistantId: "a1",
  assistantName: "Cadet",
  conversationId: "c1",
};

afterEach(() => {
  cleanup();
  notifyCalls = [];
  act(() => {
    useViewerStore.getState().reset();
  });
});

describe("useChannelSetupCloseNotify", () => {
  test("fires once with the open-time payload when the drawer closes", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    expect(notifyCalls).toHaveLength(0);

    act(() => {
      useViewerStore.getState().closeChannelSetup();
    });
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]).toEqual(PAYLOAD);
  });

  test("stays quiet when the drawer was never open", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().closeChannelSetup();
    });
    expect(notifyCalls).toHaveLength(0);
  });

  test("treats another panel replacing the drawer as a close", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    act(() => {
      useViewerStore.getState().openToolDetail({
        toolCallId: "t1",
        toolName: "bash",
        title: "Running command",
        activity: "",
        input: {},
        status: "completed",
      });
    });

    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]).toEqual(PAYLOAD);
  });

  test("stays quiet when the same wizard is re-shown over itself", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    act(() => {
      useViewerStore.getState().openChannelSetup({ ...PAYLOAD });
    });

    expect(notifyCalls).toHaveLength(0);
  });

  test("notifies the replaced wizard when a different one takes its place", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    act(() => {
      useViewerStore.getState().openChannelSetup({
        ...PAYLOAD,
        channel: "telegram",
        conversationId: "c2",
      });
    });

    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]?.channel).toBe("slack");
  });

  test("fires again on a re-open → re-close cycle", () => {
    render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    act(() => {
      useViewerStore.getState().closeChannelSetup();
    });
    act(() => {
      useViewerStore.getState().openChannelSetup({
        ...PAYLOAD,
        channel: "telegram",
      });
    });
    act(() => {
      useViewerStore.getState().closeChannelSetup();
    });

    expect(notifyCalls).toHaveLength(2);
    expect(notifyCalls[1]?.channel).toBe("telegram");
  });

  test("stops observing after unmount", () => {
    const { unmount } = render(<Harness />);

    act(() => {
      useViewerStore.getState().openChannelSetup(PAYLOAD);
    });
    unmount();
    act(() => {
      useViewerStore.getState().closeChannelSetup();
    });

    expect(notifyCalls).toHaveLength(0);
  });
});
