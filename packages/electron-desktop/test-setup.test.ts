import { beforeEach, describe, expect, mock, test } from "bun:test";
import { electronMock } from "./test-setup";

import type {} from "@mycadet/ipc-contract";

import {
  FILE_OPEN_DRAIN,
  FILE_OPEN_EVENT,
  FILE_OPEN_SUBSCRIBE,
  FILE_OPEN_UNSUBSCRIBE,
  type CadetBridge,
} from "@mycadet/ipc-contract";

// Captures every `new BrowserWindow(...)` so assertions can inspect the
// sealed `webPreferences` the seam injects, and exposes the per-window
// `webContents` listener/handler registrations the navigation policy installs.
interface CapturedWindow {
  options: Record<string, unknown>;
  webPreferences: Record<string, unknown>;
  navigationListeners: Array<(event: unknown) => void>;
  windowOpenHandler: (() => { action: "deny" | "allow" }) | null;
}

let constructed: CapturedWindow[] = [];

// Mutable so individual tests can flip packaged/dev and re-import-free assert
// the `devTools` gate, mirroring how the real `app.isPackaged` differs between
// a dev run and a shipped build.
const appState = { isPackaged: false };
const DEBUG_DEVTOOLS_DEFINE = "__CADET_ENABLE_CHROME_DEVTOOLS__";

// The ipcRenderer surface serves every preload-side suite below; `on` both
// records its calls (for the deep-links handler capture) and files listeners
// by channel (so the paths tests can drive deliveries).
type Listener = (...args: unknown[]) => void;
const listeners = new Map<string, Listener>();
const invoke = mock(() => Promise.resolve(["C:\\例.cadet"]));
const on = mock((_channel: string, listener: Listener) => {
  listeners.set(_channel, listener);
});
const off = mock((_channel: string, _listener: unknown) => undefined);
const send = mock((_channel: string, ..._args: unknown[]) => undefined);
const getPathForFile = mock(() => "C:\\Projects\\例.cadet");

mock.module("electron", () =>
  electronMock({
    app: appState,
    BrowserWindow: class {
      constructor(options: Record<string, unknown>) {
        const webPreferences: Record<string, unknown> = {};
        Object.assign(webPreferences, options.webPreferences);
        const captured: CapturedWindow = {
          options,
          webPreferences,
          navigationListeners: [],
          windowOpenHandler: null,
        };
        const webContents = {
          on: (event: string, listener: (...args: unknown[]) => void) => {
            if (event === "will-navigate") {
              captured.navigationListeners.push(listener);
            }
            return webContents;
          },
          setWindowOpenHandler: (
            handler: () => { action: "deny" | "allow" },
          ) => {
            captured.windowOpenHandler = handler;
          },
        };
        Object.assign(this, { webContents });
        constructed.push(captured);
      }
    },
    ipcRenderer: {
      invoke,
      off,
      on,
      send,
    },
    webUtils: { getPathForFile },
  }),
);

const { createWindow, hardenedWebPreferences } = await import("./src/windows");

beforeEach(() => {
  constructed = [];
  appState.isPackaged = false;
  Reflect.deleteProperty(globalThis, DEBUG_DEVTOOLS_DEFINE);
});

describe("hardenedWebPreferences", () => {
  test("sets the full hardened baseline and excludes preload", () => {
    const prefs = hardenedWebPreferences();
    expect(prefs).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    });
    // `preload` is role-specific and supplied by each caller, never by the
    // shared baseline.
    expect("preload" in prefs).toBe(false);
  });

  test("enables devTools in dev and disables it when packaged", () => {
    appState.isPackaged = false;
    expect(hardenedWebPreferences().devTools).toBe(true);
    appState.isPackaged = true;
    expect(hardenedWebPreferences().devTools).toBe(false);
  });

  test("enables devTools in a packaged debug build", () => {
    appState.isPackaged = true;
    Reflect.set(globalThis, DEBUG_DEVTOOLS_DEFINE, true);
    expect(hardenedWebPreferences().devTools).toBe(true);
  });
});

describe("createWindow", () => {
  test("seals the hardened webPreferences and wires the preload", () => {
    createWindow({ browserWindow: { width: 100 }, navigation: "deny-all" });

    expect(constructed).toHaveLength(1);
    const webPreferences = constructed[0]?.webPreferences;
    expect(webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      devTools: true,
    });
    expect(webPreferences.preload).toContain("preload/index.js");
    // Caller-supplied window options pass through untouched.
    expect(constructed[0]?.options.width).toBe(100);
  });

  test("disables devTools on the window in a packaged build", () => {
    appState.isPackaged = true;
    createWindow({ browserWindow: {}, navigation: "deny-all" });
    const webPreferences = constructed[0]?.webPreferences;
    expect(webPreferences.devTools).toBe(false);
  });

  test("deny-all blocks top-level navigation and popups", () => {
    createWindow({ browserWindow: {}, navigation: "deny-all" });
    const win = constructed[0];

    let prevented = false;
    win?.navigationListeners.forEach((listener) =>
      listener({ preventDefault: () => (prevented = true) }),
    );
    expect(prevented).toBe(true);
    expect(win?.windowOpenHandler?.()).toEqual({ action: "deny" });
  });

  test("custom navigation delegates to the guard and installs no deny-all", () => {
    let guardedWindow: unknown = null;
    createWindow({
      browserWindow: {},
      navigation: { installGuard: (win) => (guardedWindow = win) },
    });
    const win = constructed[0];

    // The guard receives the constructed window…
    expect(guardedWindow).not.toBeNull();
    // …and the seam leaves navigation/window-open to that guard (and the
    // global `web-contents-created` handler) rather than denying outright.
    expect(win?.navigationListeners).toHaveLength(0);
    expect(win?.windowOpenHandler).toBeNull();
  });
});

// merged from src/preload/features/deep-links.test.ts
const { deepLinksBridge, launchAtLoginBridge } =
  await import("./src/preload/factories");

test("contributes deep-link delivery and launch-at-login IPC", async () => {
  const bridge: Partial<CadetBridge> = {
    deepLinks: deepLinksBridge,
    launchAtLogin: launchAtLoginBridge,
  };
  const callback = mock(() => undefined);

  await bridge.deepLinks?.drain();
  const unsubscribe = bridge.deepLinks?.onLink(callback);
  await bridge.launchAtLogin?.get();
  await bridge.launchAtLogin?.set(true);

  expect(invoke).toHaveBeenCalledWith("cadet:deepLinks:drain");
  expect(send).toHaveBeenCalledWith("cadet:deepLinks:subscribe");
  expect(invoke).toHaveBeenCalledWith("cadet:launchAtLogin:get");
  expect(invoke).toHaveBeenCalledWith("cadet:launchAtLogin:set", true);

  const [channel, handler] =
    on.mock.calls.find(([c]) => c === "cadet:deepLinks:event") ?? [];
  if (channel !== "cadet:deepLinks:event" || !handler) {
    throw new Error("Deep-link event handler was not registered");
  }
  handler({}, { kind: "send", message: "hello" });
  expect(callback).toHaveBeenCalledWith({ kind: "send", message: "hello" });

  unsubscribe?.();
  expect(off).toHaveBeenCalledWith(
    "cadet:deepLinks:event",
    expect.any(Function),
  );
  expect(send).toHaveBeenCalledWith("cadet:deepLinks:unsubscribe");
});

// merged from src/preload/features/paths.test.ts
const { fileOpenSurfaces } = await import("./src/file-open-preload");
const bridge: Partial<CadetBridge> = fileOpenSurfaces;

test("resolves only native File paths and returns null when unavailable", () => {
  const file = new File(["bundle"], "例.cadet");

  expect(bridge.paths?.getPathForFile(file)).toBe("C:\\Projects\\例.cadet");
  getPathForFile.mockImplementationOnce(() => "");
  expect(bridge.paths?.getPathForFile(file)).toBeNull();
  getPathForFile.mockImplementationOnce(() => {
    throw new Error("not a native File");
  });
  expect(bridge.paths?.getPathForFile(file)).toBeNull();
});

test("drains and subscribes through the committed file-open bridge", async () => {
  expect(await bridge.fileOpen?.drain()).toEqual(["C:\\例.cadet"]);
  expect(invoke).toHaveBeenCalledWith(FILE_OPEN_DRAIN);

  const received: string[] = [];
  const unsubscribe = bridge.fileOpen?.onFile((filePath) => {
    received.push(filePath);
  });
  listeners.get(FILE_OPEN_EVENT)?.({}, "C:\\live.cadet");
  expect(received).toEqual(["C:\\live.cadet"]);
  expect(send).toHaveBeenCalledWith(FILE_OPEN_SUBSCRIBE);

  unsubscribe?.();
  expect(send).toHaveBeenCalledWith(FILE_OPEN_UNSUBSCRIBE);
  expect(off).toHaveBeenCalledWith(
    FILE_OPEN_EVENT,
    listeners.get(FILE_OPEN_EVENT),
  );
});
