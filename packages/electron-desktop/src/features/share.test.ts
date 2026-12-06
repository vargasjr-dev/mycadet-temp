import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { WebContents } from "electron";
import { electronMock } from "../../test-setup";
import { tmpdir } from "node:os";
import path from "node:path";

import type { z } from "zod";

// Capture the invocable IPC registration `install` makes so the tests can
// drive the handler directly without a real `ipcMain`. The sender-origin guard
// inside the real `handle` is covered by the ipc suite, so it's intentionally
// absent here.
type Handler = (args: unknown[], event: unknown) => unknown;
type Registration = {
  channel: string;
  schema: z.ZodType<unknown[]>;
  fn: Handler;
};
const handleRegistrations: Registration[] = [];
mock.module("../ipc", () => ({
  handle: (channel: string, schema: z.ZodType<unknown[]>, fn: Handler) => {
    handleRegistrations.push({ channel, schema, fn });
  },
}));

// `node:fs/promises` is mocked so the temp-file dance and the stale-dir sweep
// are asserted structurally — no real disk access. `node:os` / `node:path`
// stay real (pure helpers), so the asserted paths match what production builds.
const mkdtempMock = mock((prefix: string) =>
  Promise.resolve(`${prefix}abc123`),
);
const writeFileMock = mock((_path: string, _data: unknown) =>
  Promise.resolve(),
);
const readdirMock = mock((_path: string) => Promise.resolve<string[]>([]));
const rmMock = mock((_path: string, _opts: unknown) => Promise.resolve());
const statMock = mock((_path: string) => Promise.resolve({ mtimeMs: 0 }));
const copyFileMock = mock((_from: string, _to: string) => Promise.resolve());
mock.module("node:fs/promises", () => ({
  mkdtemp: mkdtempMock,
  writeFile: writeFileMock,
  readdir: readdirMock,
  rm: rmMock,
  stat: statMock,
  copyFile: copyFileMock,
}));

// What the share sheet was handed, recorded by the stub class below.
const sharePopups: Array<{ filePaths: string[]; window?: unknown }> = [];

// The Save-As dialog, shared by both shells' arms: the anchor-less arm calls
// it with the options object alone, the anchored arm with (window, options) —
// the recorder normalizes both so every suite reads the same shape.
type SaveDialogResult = { canceled: boolean; filePath?: string };
type SaveDialogOptions = { defaultPath?: string };
let saveDialogResult: SaveDialogResult = { canceled: true };
const saveDialogCalls: Array<{ options: SaveDialogOptions }> = [];
type ShowSaveDialogArgs =
  | [options: SaveDialogOptions]
  | [window: unknown, options: SaveDialogOptions];
const showSaveDialog = mock((...args: ShowSaveDialogArgs) => {
  const options = args.length === 2 ? args[1] : args[0];
  saveDialogCalls.push({ options });
  return Promise.resolve(saveDialogResult);
});

// The anchor resolution, flipped per suite: the darwin presenter tests leave
// it unresolved (the anchor-less arms), the win32 Save-As test anchors it.
let windowAnchor: unknown;
const anchoredWindow = { id: 1 };

// Collected `app.once("before-quit")` listeners for the teardown assertions.
const beforeQuitListeners: Array<() => void> = [];
const USER_DATA_DIR = "/nonexistent-user-data";

mock.module("electron", () =>
  electronMock({
    app: {
      getVersion: () => "0.0.0",
      getName: () => "Cadet",
      isPackaged: false,
      getAppPath: () => "/nonexistent-app-path",
      getPath: (name: string) =>
        name === "userData" ? USER_DATA_DIR : "/nonexistent-path",
      once: (event: string, listener: () => void) => {
        if (event === "before-quit") {
          beforeQuitListeners.push(listener);
        }
      },
    },
    // The darwin share sheet itself: the presenter builds it at present
    // time; the stub records what it was handed.
    ShareMenu: class {
      filePaths: string[];
      constructor(options: { filePaths: string[] }) {
        this.filePaths = options.filePaths;
      }
      popup(options: { window?: unknown }) {
        sharePopups.push({
          filePaths: this.filePaths,
          window: options.window,
        });
      }
    },
    // The classic shells' Save-As: the whole dialog object rides the
    // top-level replace rule, and showSaveDialog is the only member the
    // share feature reads.
    dialog: { showSaveDialog },
    BrowserWindow: { fromWebContents: () => windowAnchor },
  }),
);

const realPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "darwin" });
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

const { install, sharePresenter, sweepStaleShareDirs } =
  await import("./share");

install();

// install kicks off a startup sweep (a `readdir`) synchronously; snapshot the
// call count before `beforeEach` clears the mocks.
const readdirCallsAtInstall = readdirMock.mock.calls.length;

const shareReg = (): Registration =>
  handleRegistrations.find((r) => r.channel === "cadet:share:file")!;

// A stand-in for `IpcMainInvokeEvent` — the handler only reads `.sender`.
const fakeSender = { id: 1 };
const fakeEvent = { sender: fakeSender };
// The presenters' param types name WebContents; the handler path (driven
// through the untyped registration above) needs no such cast.
const senderAsWebContents = fakeSender as unknown as WebContents;

const bytes = new Uint8Array([1, 2, 3, 4]);
const expectedDir = `${path.join(tmpdir(), "cadet-share-")}abc123`;
const STALE_MS = 60 * 60 * 1000;

beforeEach(() => {
  sharePopups.length = 0;
  mkdtempMock.mockClear();
  writeFileMock.mockClear();
  rmMock.mockClear();
  readdirMock.mockReset();
  readdirMock.mockReturnValue(Promise.resolve<string[]>([]));
  statMock.mockReset();
  statMock.mockImplementation((_path: string) =>
    Promise.resolve({ mtimeMs: Date.now() }),
  );
  copyFileMock.mockClear();
  saveDialogResult = { canceled: true };
  saveDialogCalls.length = 0;
  showSaveDialog.mockClear();
  windowAnchor = undefined;
});

describe("install wiring", () => {
  test("registers cadet:share:file exactly once over the invocable `handle` path", () => {
    const matches = handleRegistrations.filter(
      (r) => r.channel === "cadet:share:file",
    );
    expect(matches).toHaveLength(1);
  });

  test("kicks off a single startup sweep", () => {
    expect(readdirCallsAtInstall).toBe(1);
  });
});

describe("ShareFileArgs schema", () => {
  test("accepts a [Uint8Array, non-empty string] tuple", () => {
    expect(shareReg().schema.safeParse([bytes, "report.pdf"]).success).toBe(
      true,
    );
  });

  test("rejects an empty filename", () => {
    expect(shareReg().schema.safeParse([bytes, ""]).success).toBe(false);
  });

  test("rejects wrong types, missing args, and extra args", () => {
    const schema = shareReg().schema;
    expect(schema.safeParse(["not-bytes", "report.pdf"]).success).toBe(false);
    expect(schema.safeParse([bytes]).success).toBe(false);
    expect(schema.safeParse([bytes, 42]).success).toBe(false);
    expect(schema.safeParse([bytes, "report.pdf", "extra"]).success).toBe(
      false,
    );
    expect(schema.safeParse([]).success).toBe(false);
  });
});

describe("staged share handler", () => {
  test("writes the bytes to a fresh temp file and hands the presenter that path", async () => {
    // WHEN the renderer shares a file
    await shareReg().fn([bytes, "report.pdf"], fakeEvent);

    // THEN the bytes are written under a throwaway temp dir…
    expect(mkdtempMock).toHaveBeenCalledWith(
      path.join(tmpdir(), "cadet-share-"),
    );
    const expectedPath = path.join(expectedDir, "report.pdf");
    expect(writeFileMock).toHaveBeenCalledWith(expectedPath, bytes);

    // …and the share sheet is built on exactly that path.
    expect(sharePopups).toEqual([
      { filePaths: [expectedPath], window: undefined },
    ]);
  });

  test("strips path components from the renderer filename, keeping the write inside the temp dir", async () => {
    // WHEN a filename carries directory traversal
    await shareReg().fn([bytes, "../../etc/passwd"], fakeEvent);

    // THEN only the basename is used, so the write stays in the temp dir
    const expectedPath = path.join(expectedDir, "passwd");
    expect(writeFileMock).toHaveBeenCalledWith(expectedPath, bytes);
    expect(sharePopups[0]?.filePaths).toEqual([expectedPath]);
  });

  test("never deletes the fresh temp dir — only stale dirs are swept", async () => {
    await shareReg().fn([bytes, "report.pdf"], fakeEvent);

    // Cleanup is intentionally NOT tied to the picker closing: a picker's
    // close callback fires the moment a service is selected, not when the
    // service is done reading the file. The just-written (fresh) dir is
    // never swept — only stale dirs are.
    expect(rmMock).not.toHaveBeenCalled();
  });
});

describe("the classic shells' Save-As presenter", () => {
  // The selector reads the platform at call time, so the classic arm is
  // driven under a non-darwin pin; afterEach restores the real one.
  const presenter = () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    return sharePresenter();
  };
  const stagedPath = path.join(expectedDir, "report.pdf");

  test("lands the staged file through Save-As at the sanitized name", async () => {
    saveDialogResult = {
      canceled: false,
      filePath: "/home/me/Downloads/report.pdf",
    };

    await presenter()({
      filePath: stagedPath,
      sender: senderAsWebContents,
    });

    // The anchor-less dialog arm — the sender's window doesn't resolve in
    // this suite — carries the staged file's sanitized basename.
    expect(showSaveDialog).toHaveBeenCalledWith({ defaultPath: "report.pdf" });
    expect(copyFileMock).toHaveBeenCalledWith(
      stagedPath,
      "/home/me/Downloads/report.pdf",
    );
  });

  test("a canceled Save-As leaves the staged file for the stale sweep", async () => {
    await presenter()({
      filePath: stagedPath,
      sender: senderAsWebContents,
    });

    expect(copyFileMock).not.toHaveBeenCalled();
  });
});

describe("sweepStaleShareDirs", () => {
  const dirPath = (name: string): string => path.join(tmpdir(), name);

  test("removes only stale staged dirs, sparing fresh ones and unrelated entries", async () => {
    const now = Date.now();
    const mtimes: Record<string, number> = {
      "cadet-share-old": now - 2 * STALE_MS, // stale → removed
      "cadet-share-fresh": now - 1000, // in-flight → kept
      "cadet-share-old2": now - (STALE_MS + 5000), // stale → removed
    };
    readdirMock.mockReturnValue(
      Promise.resolve([
        "cadet-share-old",
        "cadet-share-fresh",
        "cadet-unrelated-entry",
        "cadet-share-old2",
      ]),
    );
    statMock.mockImplementation((p: string) =>
      Promise.resolve({ mtimeMs: mtimes[path.basename(p)] ?? now }),
    );

    await sweepStaleShareDirs();

    expect(rmMock).toHaveBeenCalledTimes(2);
    expect(rmMock).toHaveBeenCalledWith(dirPath("cadet-share-old"), {
      recursive: true,
      force: true,
    });
    expect(rmMock).toHaveBeenCalledWith(dirPath("cadet-share-old2"), {
      recursive: true,
      force: true,
    });
    // A fresh staged dir might still be open by the selected service —
    // never deleted, even though it matches the prefix.
    expect(rmMock).not.toHaveBeenCalledWith(
      dirPath("cadet-share-fresh"),
      expect.anything(),
    );
    // Unrelated temp dirs aren't even stat'd.
    expect(statMock).not.toHaveBeenCalledWith(dirPath("cadet-unrelated-entry"));
  });

  test("leaves everything in place when no share dir is stale", async () => {
    const now = Date.now();
    readdirMock.mockReturnValue(
      Promise.resolve(["cadet-share-a", "cadet-share-b"]),
    );
    statMock.mockImplementation(() => Promise.resolve({ mtimeMs: now - 1000 }));

    await sweepStaleShareDirs();

    expect(rmMock).not.toHaveBeenCalled();
  });

  test("swallows a readdir failure without throwing or deleting", async () => {
    readdirMock.mockImplementation(() =>
      Promise.reject(new Error("tmpdir unreadable")),
    );

    await expect(sweepStaleShareDirs()).resolves.toBeUndefined();
    expect(rmMock).not.toHaveBeenCalled();
  });

  test("a stat failure on one dir doesn't block sweeping the others", async () => {
    const now = Date.now();
    readdirMock.mockReturnValue(
      Promise.resolve(["cadet-share-bad", "cadet-share-old"]),
    );
    statMock.mockImplementation((p: string) =>
      path.basename(p) === "cadet-share-bad"
        ? Promise.reject(new Error("stat failed"))
        : Promise.resolve({ mtimeMs: now - 2 * STALE_MS }),
    );

    await expect(sweepStaleShareDirs()).resolves.toBeUndefined();
    expect(rmMock).toHaveBeenCalledTimes(1);
    expect(rmMock).toHaveBeenCalledWith(dirPath("cadet-share-old"), {
      recursive: true,
      force: true,
    });
  });
});

// merged from src/features/notifications-share.test.ts — the win32 sanitizer
// shapes, the anchored Save-As arm, and the window-attention install. This
// file's shared mocks cover the plumbing; each test re-pins win32 since the
// presenter afterEach above restores the real platform between tests.
const asWin32 = (fn: () => void | Promise<void>) => async (): Promise<void> => {
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await fn();
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform });
  }
};

mock.module("../app-logger", () => ({
  getLogFilePaths: () => [],
  default: { info: () => undefined, warn: () => undefined },
}));
mock.module("../main-window", () => ({
  ensureVisible: () => Promise.resolve(),
}));
// The window-attention module pulls `electron.Notification`, which does not
// exist outside an Electron runtime.
mock.module("../notifications", () => ({
  __resetForTesting: () => undefined,
  __setDeliveryTimeoutForTesting: () => undefined,
  CATEGORY_ACTIONS: {},
  NOTIFICATION_CATEGORIES: [],
  createElectronNotification: () => undefined,
  isPreparedNotificationSenderCurrent: () => true,
  configureNotifications: () => undefined,
  installNotifications: () => undefined,
}));
const windowAttentionInstalls = { count: 0 };
const teardownWindowAttention = mock(() => undefined);
mock.module("../window-attention", () => ({
  installWindowAttention: () => {
    windowAttentionInstalls.count += 1;
    return teardownWindowAttention;
  },
}));

const { install: windowAttentionInstall } = await import("./window-attention");
const { install: shareInstall, sanitizeFilename } = await import("./share");

beforeEach(() => {
  saveDialogCalls.length = 0;
  saveDialogResult = { canceled: true };
  beforeQuitListeners.length = 0;
  windowAttentionInstalls.count = 0;
  teardownWindowAttention.mockClear();
});

describe("window attention feature", () => {
  test("installs the window-attention publisher and tears it down on quit", () => {
    windowAttentionInstall();

    expect(windowAttentionInstalls.count).toBe(1);
    expect(teardownWindowAttention).not.toHaveBeenCalled();

    expect(beforeQuitListeners).toHaveLength(1);
    beforeQuitListeners[0]!();
    expect(teardownWindowAttention).toHaveBeenCalledTimes(1);
  });
});

describe("share feature", () => {
  const installShare = (): Registration => {
    shareInstall();
    // Each `install` freezes the presenter at its own platform stamp, so the
    // win32 arm this suite drives is the freshest registration.
    const registration = handleRegistrations.findLast(
      (candidate) => candidate.channel === "cadet:share:file",
    );
    if (!registration) throw new Error("share handler was not registered");
    return registration;
  };

  test(
    "sanitizeFilename strips directories and invalid characters",
    asWin32(() => {
      // Forward slashes are separators on every host; the host's own
      // basename rules (path.basename) strip the rest, so only the invalid
      // characters survive the regex.
      expect(sanitizeFilename("nested/dir/受信 rėsumė.txt")).toBe(
        "受信 rėsumė.txt",
      );
      expect(sanitizeFilename("évil<name>.txt")).toBe("évil_name_.txt");
      expect(sanitizeFilename("///")).toBe("download");
    }),
  );

  test(
    "writes the bytes to the picked path and cancelling writes nothing",
    asWin32(async () => {
      windowAnchor = anchoredWindow;
      const target = path.join(
        `${path.join(tmpdir(), "cadet-share-test-")}abc123`,
        "out.bin",
      );
      saveDialogResult = { canceled: false, filePath: target };
      const shared = new Uint8Array([1, 2, 3]);

      await installShare().fn([shared, "../report:v1.pdf"], {
        sender: {},
      });
      expect(saveDialogCalls[0]?.options.defaultPath).toBe("report_v1.pdf");
      // Staging keeps the raw basename; sanitization happens at the dialog.
      expect(writeFileMock).toHaveBeenCalledWith(
        path.join(expectedDir, "report:v1.pdf"),
        shared,
      );
      expect(copyFileMock).toHaveBeenCalledWith(
        path.join(expectedDir, "report:v1.pdf"),
        target,
      );

      saveDialogResult = { canceled: true };
      await expect(
        installShare().fn([shared, "a.txt"], { sender: {} }),
      ).resolves.toBeUndefined();
      expect(saveDialogCalls).toHaveLength(2);
      expect(copyFileMock).toHaveBeenCalledTimes(1);
    }),
  );
});
