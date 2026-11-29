/**
 * Behavioral tests for the onboarding "connect to existing" screen: the
 * pasted address starts the pairing, the approval code renders while the
 * host polls, an `imported` answer selects the entry and hands off to the
 * assistant page the way a completed hatch does, and leaving the screen
 * cancels the live session.
 *
 * Self-contained mocks — run this file solo (`mock.module` leaks across a
 * shared `bun test` run).
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { routes } from "@app/utils/routes";

// --- Mutable per-test state, reset in beforeEach ------------------------------

const navigateMock = mock((_to: string, _opts?: unknown) => {});

const startAssistantPairingMock = mock(
  async (
    _address?: string,
  ): Promise<
    | {
        ok: true;
        handle: string;
        userCode: string | null;
        expiresAt: string;
        intervalSeconds: number;
      }
    | { ok: false; error: string }
  > => ({
    ok: true as const,
    handle: "handle-1",
    userCode: "ABCD-1234",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    intervalSeconds: 1,
  }),
);

type PollOk = {
  ok: true;
  status: "pending" | "imported";
  expiresAt?: string;
  intervalSeconds?: number;
  assistantId?: string;
  accessOnly?: boolean;
};
let pollBehavior: () => Promise<
  PollOk | { ok: false; error: string; reason?: string }
> = () => Promise.resolve({ ok: true, status: "pending" });
const pollAssistantPairingMock = mock((_handle?: string) => pollBehavior());

const cancelAssistantPairingMock = mock(async (_handle?: string) => {});
const writeSelectedAssistantIdMock = mock((_id: string) => {});

// --- Mocks --------------------------------------------------------------------

mock.module("react-router", () => ({
  useNavigate: () => navigateMock,
}));

const operationsActual = await import("@app/assistant/operations");
mock.module("@app/assistant/operations", () => ({
  ...operationsActual,
  startAssistantPairing: startAssistantPairingMock,
  pollAssistantPairing: pollAssistantPairingMock,
  cancelAssistantPairing: cancelAssistantPairingMock,
}));

const selectionActual =
  await import("@app/assistant/selected-assistant-storage");
mock.module("@app/assistant/selected-assistant-storage", () => ({
  ...selectionActual,
  writeSelectedAssistantId: writeSelectedAssistantIdMock,
}));

const { ConnectScreen } =
  await import("@app/domains/onboarding/pages/connect-screen");

describe("connect screen", () => {
  beforeEach(() => {
    navigateMock.mockClear();
    startAssistantPairingMock.mockClear();
    pollAssistantPairingMock.mockClear();
    cancelAssistantPairingMock.mockClear();
    writeSelectedAssistantIdMock.mockClear();
    pollBehavior = () => Promise.resolve({ ok: true, status: "pending" });
    startAssistantPairingMock.mockImplementation(async () => ({
      ok: true as const,
      handle: "handle-1",
      userCode: "ABCD-1234",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      intervalSeconds: 1,
    }));
  });

  afterEach(() => {
    cleanup();
  });

  test("submits the pasted address and shows the approval code", async () => {
    const view = render(<ConnectScreen />);

    const input = view.container.querySelector("input");
    fireEvent.change(input!, {
      target: { value: "https://my-assistant.ts.net" },
    });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() =>
      expect(startAssistantPairingMock).toHaveBeenCalledWith(
        "https://my-assistant.ts.net",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("pairing-code").textContent).toBe("ABCD-1234"),
    );
  });

  test("an `imported` answer selects the entry and hands off to the assistant page", async () => {
    pollBehavior = () =>
      Promise.resolve({
        ok: true,
        status: "imported",
        assistantId: "paired-my-assistant-ts-net",
        accessOnly: false,
      });

    const view = render(<ConnectScreen />);
    const input = view.container.querySelector("input");
    fireEvent.change(input!, {
      target: { value: "https://my-assistant.ts.net" },
    });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() =>
      expect(writeSelectedAssistantIdMock).toHaveBeenCalledWith(
        "paired-my-assistant-ts-net",
      ),
    );
    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith(routes.assistant, {
        replace: true,
        state: { assistantSelection: { id: "paired-my-assistant-ts-net" } },
      }),
    );
  });

  test("a refused address surfaces the host's error with a way back", async () => {
    startAssistantPairingMock.mockImplementation(async () => ({
      ok: false as const,
      error: "That address can't be paired.",
    }));

    const view = render(<ConnectScreen />);
    const input = view.container.querySelector("input");
    fireEvent.change(input!, { target: { value: "http://localhost:8080" } });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "That address can't be paired.",
      ),
    );
    expect(screen.getByText("Try again")).toBeDefined();
  });

  test("a settled poll failure surfaces the host's error", async () => {
    pollBehavior = () =>
      Promise.resolve({
        ok: false,
        error: "The pairing code expired.",
        reason: "expired",
      });

    const view = render(<ConnectScreen />);
    const input = view.container.querySelector("input");
    fireEvent.change(input!, {
      target: { value: "https://my-assistant.ts.net" },
    });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "The pairing code expired.",
      ),
    );
  });

  test("leaving the screen cancels the live pairing session", async () => {
    const view = render(<ConnectScreen />);
    const input = view.container.querySelector("input");
    fireEvent.change(input!, {
      target: { value: "https://my-assistant.ts.net" },
    });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() =>
      expect(screen.getByTestId("pairing-code")).toBeDefined(),
    );

    view.unmount();
    await waitFor(() =>
      expect(cancelAssistantPairingMock).toHaveBeenCalledWith("handle-1"),
    );
  });
});
