import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { WebContents } from "electron";
import { electronMock } from "../../test-setup";
import { tmpdir } from "node:os";
import path from "node:path";

import type { z } from "zod";

import { readFile } from "node:fs/promises";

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

// What the Save-As dialog answers, re-set per test.
const saveDialogMock = mock((_options: unknown) =>
  Promise.resolve({ canceled: true, filePath: "" }),
);

mock.module("electron", () =>
  electronMock({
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
    dialog: { showSaveDialog: saveDialogMock },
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
  saveDialogMock.mockClear();
  saveDialogMock.mockImplementation(() =>
    Promise.resolve({ canceled: true, filePath: "" }),
  );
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
    saveDialogMock.mockImplementation(() =>
      Promise.resolve({
        canceled: false,
        filePath: "/home/me/Downloads/report.pdf",
      }),
    );

    await presenter()({
      filePath: stagedPath,
      sender: senderAsWebContents,
    });

    // The anchor-less dialog arm — the sender's window doesn't resolve in
    // this suite — carries the staged file's sanitized basename.
    expect(saveDialogMock).toHaveBeenCalledWith({ defaultPath: "report.pdf" });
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

// merged from packages/electron-desktop/src/features/notifications-share.test.ts
// The share feature's sanitizer follows the platform's basename rules; this
// suite asserts the Windows shape. The isolated runner gives each test file
// its own process, so the stamp is safe to hold for the whole file.
Object.defineProperty(process, "platform", { value: "win32" });

// Windows pieces only: the save-dialog share handler. Shared behavior is
// covered in packages/electron-desktop.

type SaveDialogResult = { canceled: boolean; filePath?: string };
let notifications_share__saveDialogResult: SaveDialogResult = {
  canceled: true,
};
const notifications_share__saveDialogCalls: Array<{
  options: { defaultPath?: string };
}> = [];

const notifications_share__quitListeners: Array<() => void> = [];
const notifications_share__userDataDir = "/nonexistent-user-data";
mock.module("electron", () =>
  electronMock({
    app: {
      getVersion: () => "0.0.0",
      getName: () => "Cadet",
      isPackaged: false,
      getAppPath: () => "/nonexistent-app-path",
      getPath: (name: string) =>
        name === "userData"
          ? notifications_share__userDataDir
          : "/nonexistent-path",
      once: (event: string, listener: () => void) => {
        if (event === "before-quit") {
          notifications_share__quitListeners.push(listener);
        }
      },
    },
    dialog: {
      showSaveDialog: (_window: unknown, options: { defaultPath?: string }) => {
        notifications_share__saveDialogCalls.push({ options });
        return Promise.resolve(notifications_share__saveDialogResult);
      },
    },
    BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
  }),
);

type HandleRegistration = {
  channel: string;
  schema: z.ZodType<unknown[]>;
  fn: (args: unknown[], event: unknown) => unknown;
};
const notifications_share__handleRegistrations: HandleRegistration[] = [];
mock.module("../ipc", () => ({
  handle: (
    channel: string,
    schema: z.ZodType<unknown[]>,
    fn: (args: unknown[], event: unknown) => unknown,
  ) => {
    notifications_share__handleRegistrations.push({ channel, schema, fn });
  },
}));
mock.module("../app-logger", () => ({
  getLogFilePaths: () => [],
  default: { info: () => undefined, warn: () => undefined },
}));
mock.module("../main-window", () => ({
  ensureVisible: () => Promise.resolve(),
}));
// The shared module imports `electron.Notification`, which does not exist
// outside an Electron runtime.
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
const notifications_share__windowAttentionInstalls = { count: 0 };
const notifications_share__teardownWindowAttention = mock(() => undefined);
mock.module("../window-attention", () => ({
  installWindowAttention: () => {
    notifications_share__windowAttentionInstalls.count += 1;
    return notifications_share__teardownWindowAttention;
  },
}));

const { install: windowAttentionInstall } = await import("./window-attention");
const { install: shareInstall, sanitizeFilename } = await import("./share");

beforeEach(() => {
  notifications_share__handleRegistrations.length = 0;
  notifications_share__saveDialogCalls.length = 0;
  notifications_share__saveDialogResult = { canceled: true };
  notifications_share__quitListeners.length = 0;
  notifications_share__windowAttentionInstalls.count = 0;
  notifications_share__teardownWindowAttention.mockClear();
});

describe("window attention feature", () => {
  test("installs the window-attention publisher and tears it down on quit", () => {
    windowAttentionInstall();

    expect(notifications_share__windowAttentionInstalls.count).toBe(1);
    expect(notifications_share__teardownWindowAttention).not.toHaveBeenCalled();

    expect(notifications_share__quitListeners).toHaveLength(1);
    notifications_share__quitListeners[0]!();
    expect(notifications_share__teardownWindowAttention).toHaveBeenCalledTimes(
      1,
    );
  });
});

describe("share feature", () => {
  const installShare = (): HandleRegistration => {
    shareInstall();
    const registration = notifications_share__handleRegistrations.find(
      (candidate) => candidate.channel === "cadet:share:file",
    );
    if (!registration) throw new Error("share handler was not registered");
    return registration;
  };

  test("sanitizeFilename strips directories and invalid characters", () => {
    // Forward slashes are separators on every host; the host's own
    // basename rules (path.basename) strip the rest, so only the invalid
    // characters survive for the regex.
    expect(sanitizeFilename("nested/dir/受信 rėsumė.txt")).toBe(
      "受信 rėsumė.txt",
    );
    expect(sanitizeFilename("évil<name>.txt")).toBe("évil_name_.txt");
    expect(sanitizeFilename("///")).toBe("download");
  });

  test("writes the bytes to the picked path and cancelling writes nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cadet-share-test-"));
    try {
      const target = path.join(dir, "out.bin");
      notifications_share__saveDialogResult = {
        canceled: false,
        filePath: target,
      };
      const bytes = new Uint8Array([1, 2, 3]);
      await installShare().fn([bytes, "../report:v1.pdf"], { sender: {} });
      expect(notifications_share__saveDialogCalls[0]!.options.defaultPath).toBe(
        "report_v1.pdf",
      );
      expect(new Uint8Array(await readFile(target))).toEqual(bytes);

      notifications_share__saveDialogResult = { canceled: true };
      await expect(
        installShare().fn([bytes, "a.txt"], { sender: {} }),
      ).resolves.toBeUndefined();
      expect(notifications_share__saveDialogCalls).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
