import { beforeEach, describe, expect, mock, test } from "bun:test";
import { electronMock } from "@mycadet/electron-desktop/test-setup";

import type { CliPathInstallState } from "./cli-path-installer";

// ---------------------------------------------------------------------------
// Stubs and mocks
// ---------------------------------------------------------------------------

const SHIM_PATH = "/Users/test/.local/bin/cadet";
const REPAIR_HELP = "The PATH fix has been copied to your clipboard.";

const showMessageBoxMock = mock(
  async (_opts: { message: string; detail?: string }) => ({
    response: 0,
    checkboxChecked: false,
  }),
);
const showErrorBoxMock = mock((_title: string, _content: string) => undefined);
const writeTextMock = mock((_text: string) => undefined);

mock.module("electron", () =>
  electronMock({
    dialog: {
      showMessageBox: showMessageBoxMock,
      showErrorBox: showErrorBoxMock,
    },
    clipboard: { writeText: writeTextMock },
  }),
);

const getCliPathInstallStateMock = mock(
  async (): Promise<CliPathInstallState> => ({
    kind: "installed",
    inPath: true,
    runtimeReady: true,
  }),
);
const ensureCliRuntimeMock = mock(async (): Promise<void> => undefined);
const installShimMock = mock(
  (_opts: {
    overwriteForeign: boolean;
  }): "installed" | "needs-overwrite-confirmation" | "foreign" => "installed",
);
const uninstallShimMock = mock(
  (): "removed" | "not-ours" | "absent" | "blocked" => "removed",
);
const getPathRepairHelpMock = mock((): string | null => null);

mock.module("./cli-path-installer", () => ({
  getCliPathInstallState: getCliPathInstallStateMock,
  installShim: installShimMock,
  uninstallShim: uninstallShimMock,
  getShimPath: () => SHIM_PATH,
  ensureCliRuntime: ensureCliRuntimeMock,
  getPathRepairHelp: getPathRepairHelpMock,
}));

const {
  runInstallCliCommandFlow,
  runUninstallCliCommandFlow,
  isCliPathFlowInFlight,
} = await import("./cli-path-flow");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const setState = (state: CliPathInstallState) => {
  getCliPathInstallStateMock.mockResolvedValue(state);
};

const lastDialog = () => showMessageBoxMock.mock.calls.at(-1)?.[0];

beforeEach(() => {
  showMessageBoxMock.mockReset();
  showErrorBoxMock.mockClear();
  writeTextMock.mockClear();
  ensureCliRuntimeMock.mockReset();
  getCliPathInstallStateMock.mockReset();
  installShimMock.mockReset();
  uninstallShimMock.mockReset();
  getPathRepairHelpMock.mockReset();

  showMessageBoxMock.mockResolvedValue({ response: 0, checkboxChecked: false });
  ensureCliRuntimeMock.mockResolvedValue(undefined);
  getPathRepairHelpMock.mockReturnValue(null);
  setState({ kind: "installed", inPath: true, runtimeReady: true });
  installShimMock.mockReturnValue("installed");
  uninstallShimMock.mockReturnValue("removed");
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runInstallCliCommandFlow", () => {
  test("foreign file + Cancel leaves the file untouched", async () => {
    installShimMock.mockReturnValue("needs-overwrite-confirmation");
    showMessageBoxMock.mockResolvedValue({
      response: 1,
      checkboxChecked: false,
    });

    await runInstallCliCommandFlow();

    expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
    expect(showMessageBoxMock.mock.calls[0]?.[0]?.message).toBe(
      "Replace existing cadet file?",
    );
    expect(installShimMock).toHaveBeenCalledTimes(1);
    expect(installShimMock).toHaveBeenCalledWith({
      overwriteForeign: false,
    });
    expect(ensureCliRuntimeMock).not.toHaveBeenCalled();
  });

  test("foreign file + Replace retries with overwriteForeign", async () => {
    installShimMock
      .mockReturnValueOnce("needs-overwrite-confirmation")
      .mockReturnValueOnce("installed");

    await runInstallCliCommandFlow();

    expect(installShimMock).toHaveBeenCalledTimes(2);
    expect(installShimMock.mock.calls[0]?.[0]).toEqual({
      overwriteForeign: false,
    });
    expect(installShimMock.mock.calls[1]?.[0]).toEqual({
      overwriteForeign: true,
    });
    expect(ensureCliRuntimeMock).toHaveBeenCalledTimes(1);
  });

  test("provisions the CLI runtime before showing success", async () => {
    setState({ kind: "installed", inPath: true, runtimeReady: true });

    await runInstallCliCommandFlow();

    expect(ensureCliRuntimeMock).toHaveBeenCalledTimes(1);
    // State is only checked once, after install, for the success dialog.
    expect(getCliPathInstallStateMock).toHaveBeenCalledTimes(1);
    expect(lastDialog()?.message).toBe("Cadet CLI installed");
  });

  test("CLI runtime download failure points at the Repair menu item", async () => {
    ensureCliRuntimeMock.mockRejectedValue(new Error("registry unreachable"));

    await runInstallCliCommandFlow();

    expect(showMessageBoxMock).not.toHaveBeenCalled();
    expect(showErrorBoxMock).toHaveBeenCalledTimes(1);
    const [title, message] = showErrorBoxMock.mock.calls[0]!;
    expect(title).toBe("Failed to install cadet command");
    expect(message).toContain(
      `The cadet command was installed at ${SHIM_PATH}`,
    );
    expect(message).toContain("registry unreachable");
    expect(message).toContain('"Repair cadet Command"');
    expect(message).toContain("retried automatically");
  });

  test("installed + inPath shows success without touching the clipboard", async () => {
    setState({ kind: "installed", inPath: true, runtimeReady: true });

    await runInstallCliCommandFlow();

    expect(installShimMock).toHaveBeenCalledWith({
      overwriteForeign: false,
    });
    expect(lastDialog()?.message).toBe("Cadet CLI installed");
    expect(lastDialog()?.detail).toContain(SHIM_PATH);
    expect(lastDialog()?.detail).toContain('run "cadet"');
  });

  test("installed but not in PATH includes the installer's repair help", async () => {
    getPathRepairHelpMock.mockReturnValue(REPAIR_HELP);
    setState({ kind: "installed", inPath: false, runtimeReady: true });

    await runInstallCliCommandFlow();

    expect(lastDialog()?.detail).toContain(REPAIR_HELP);
    expect(lastDialog()?.detail).toContain(SHIM_PATH);
  });

  test("in-PATH installs don't ask for repair help", async () => {
    getPathRepairHelpMock.mockReturnValue(REPAIR_HELP);
    setState({ kind: "installed", inPath: true, runtimeReady: true });

    await runInstallCliCommandFlow();

    expect(lastDialog()?.detail).not.toContain(REPAIR_HELP);
  });

  test("shadowed + inPath names the winning binary and tells the user the npm install is fine to keep", async () => {
    setState({
      kind: "shadowed",
      shadowedBy: "/opt/homebrew/bin/cadet",
      inPath: true,
      runtimeReady: true,
    });

    await runInstallCliCommandFlow();

    expect(lastDialog()?.detail).toContain("/opt/homebrew/bin/cadet");
    // The npm-global install is how local hatches happen, so the copy never
    // advises uninstalling it — it explains the precedence and stops.
    expect(lastDialog()?.detail).toContain("will take precedence");
    expect(lastDialog()?.detail).toContain("fine to keep");
    expect(lastDialog()?.detail).not.toContain("npm uninstall");
    expect(lastDialog()?.detail).not.toContain("clipboard");
  });

  test("shadowed without PATH adds the repair help alongside the precedence note", async () => {
    getPathRepairHelpMock.mockReturnValue(REPAIR_HELP);
    setState({
      kind: "shadowed",
      shadowedBy: "/opt/homebrew/bin/cadet",
      inPath: false,
      runtimeReady: true,
    });

    await runInstallCliCommandFlow();

    expect(lastDialog()?.detail).toContain("will take precedence");
    expect(lastDialog()?.detail).not.toContain("npm uninstall");
    expect(lastDialog()?.detail).toContain(REPAIR_HELP);
  });

  test("the Windows arm's foreign shim reports left-in-place and skips the runtime", async () => {
    installShimMock.mockReturnValue("foreign");

    await runInstallCliCommandFlow();

    expect(ensureCliRuntimeMock).not.toHaveBeenCalled();
    expect(lastDialog()?.message).toBe("Cadet CLI not installed");
    expect(lastDialog()?.detail).toContain("left in place");
  });

  test("state check throwing surfaces via showErrorBox without rejecting", async () => {
    getCliPathInstallStateMock.mockRejectedValue(new Error("boom"));

    await runInstallCliCommandFlow();

    expect(showErrorBoxMock).toHaveBeenCalledTimes(1);
    expect(showErrorBoxMock).toHaveBeenCalledWith(
      "Failed to install cadet command",
      "boom",
    );
  });
});

describe("runUninstallCliCommandFlow", () => {
  test("Cancel skips uninstallWrapper", async () => {
    showMessageBoxMock.mockResolvedValue({
      response: 1,
      checkboxChecked: false,
    });

    await runUninstallCliCommandFlow();

    expect(showMessageBoxMock.mock.calls[0]?.[0]?.message).toBe(
      "Uninstall cadet command?",
    );
    expect(uninstallShimMock).not.toHaveBeenCalled();
  });

  test("removed shows the removal confirmation", async () => {
    uninstallShimMock.mockReturnValue("removed");

    await runUninstallCliCommandFlow();

    expect(uninstallShimMock).toHaveBeenCalledTimes(1);
    expect(lastDialog()?.detail).toBe("The cadet command was removed.");
  });

  test("not-ours refuses to remove a foreign file", async () => {
    uninstallShimMock.mockReturnValue("not-ours");

    await runUninstallCliCommandFlow();

    expect(lastDialog()?.detail).toContain("wasn't installed by Cadet");
    expect(lastDialog()?.detail).toContain("not removing it");
  });

  test("absent reports nothing to uninstall", async () => {
    uninstallShimMock.mockReturnValue("absent");

    await runUninstallCliCommandFlow();

    expect(lastDialog()?.detail).toBe("The cadet command is not installed.");
  });

  test("uninstallWrapper throwing surfaces via showErrorBox", async () => {
    uninstallShimMock.mockImplementation(() => {
      throw new Error("eperm");
    });

    await runUninstallCliCommandFlow();

    expect(showErrorBoxMock).toHaveBeenCalledWith(
      "Failed to uninstall cadet command",
      "eperm",
    );
  });
});

describe("flow re-entrancy guard", () => {
  // Parks the install flow at the (unbounded) CLI download step.
  const parkInstallFlow = () => {
    let release!: () => void;
    ensureCliRuntimeMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const flow = runInstallCliCommandFlow();
    return { flow, release: () => release() };
  };

  test("a second install invocation during an in-flight flow is a no-op", async () => {
    const { flow, release } = parkInstallFlow();
    expect(isCliPathFlowInFlight()).toBe(true);

    await runInstallCliCommandFlow();
    expect(installShimMock).toHaveBeenCalledTimes(1);

    release();
    await flow;
    expect(isCliPathFlowInFlight()).toBe(false);
    expect(installShimMock).toHaveBeenCalledTimes(1);
  });

  test("uninstall is blocked while an install flow is in flight (shared guard)", async () => {
    const { flow, release } = parkInstallFlow();

    await runUninstallCliCommandFlow();
    expect(uninstallShimMock).not.toHaveBeenCalled();
    expect(showMessageBoxMock).not.toHaveBeenCalled();

    release();
    await flow;
  });

  test("the guard is released after a failing flow", async () => {
    ensureCliRuntimeMock.mockRejectedValue(new Error("offline"));
    await runInstallCliCommandFlow();
    expect(isCliPathFlowInFlight()).toBe(false);

    ensureCliRuntimeMock.mockResolvedValue(undefined);
    await runInstallCliCommandFlow();
    expect(installShimMock).toHaveBeenCalledTimes(2);
  });
});
