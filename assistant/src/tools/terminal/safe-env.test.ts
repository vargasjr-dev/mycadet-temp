import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";

import {
  buildSanitizedEnv,
  SAFE_ENV_VARS,
  WINDOWS_SAFE_ENV_VARS,
} from "./safe-env.js";

describe("safe-env Qdrant forwarding", () => {
  const priorPort = process.env.QDRANT_HTTP_PORT;
  const priorUrl = process.env.QDRANT_URL;

  afterEach(() => {
    if (priorPort == null) {
      delete process.env.QDRANT_HTTP_PORT;
    } else {
      process.env.QDRANT_HTTP_PORT = priorPort;
    }
    if (priorUrl == null) {
      delete process.env.QDRANT_URL;
    } else {
      process.env.QDRANT_URL = priorUrl;
    }
  });

  test("QDRANT_HTTP_PORT is on the allowlist and forwarded to subprocesses", () => {
    expect(SAFE_ENV_VARS).toContain("QDRANT_HTTP_PORT");

    process.env.QDRANT_HTTP_PORT = "6543";
    const env = buildSanitizedEnv();
    expect(env.QDRANT_HTTP_PORT).toBe("6543");
  });

  test("QDRANT_URL is stripped — it would flip QdrantManager to external mode", () => {
    expect(SAFE_ENV_VARS).not.toContain("QDRANT_URL");

    process.env.QDRANT_URL = "http://external:6333";
    const env = buildSanitizedEnv();
    expect(env.QDRANT_URL).toBeUndefined();
  });
});

describe("safe-env plugin name stripping", () => {
  test("does not forward a parent-supplied CADET_PLUGIN_NAME", () => {
    expect(SAFE_ENV_VARS).not.toContain("CADET_PLUGIN_NAME");

    const env = buildSanitizedEnv("linux", {
      CADET_PLUGIN_NAME: "forged-plugin",
    });
    expect(env.CADET_PLUGIN_NAME).toBeUndefined();
  });
});

describe("safe-env CES child forwarding", () => {
  test("forwards CES IPC discovery env; strips HTTP credentials — CES has no HTTP surface", () => {
    expect(SAFE_ENV_VARS).toContain("CES_SOCKET_DIR");
    expect(SAFE_ENV_VARS).not.toContain("CES_SERVICE_TOKEN");
    expect(SAFE_ENV_VARS).not.toContain("CES_CREDENTIAL_URL");

    const env = buildSanitizedEnv("linux", {
      CES_SOCKET_DIR: "/run/ces-ipc",
      CES_SERVICE_TOKEN: "vault-bearer",
      CES_CREDENTIAL_URL: "http://127.0.0.1:8090",
    });
    expect(env.CES_SOCKET_DIR).toBe("/run/ces-ipc");
    expect(env.CES_SERVICE_TOKEN).toBeUndefined();
    expect(env.CES_CREDENTIAL_URL).toBeUndefined();
  });
});

describe("safe-env Windows forwarding", () => {
  test("forwards runtime paths only to Windows children", () => {
    const keys = [
      "SystemRoot",
      "COMSPEC",
      "USERPROFILE",
      "LOCALAPPDATA",
      "PATHEXT",
    ] as const;
    const previous = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );

    try {
      process.env.SystemRoot = "C:\\Windows";
      process.env.COMSPEC = "C:\\Windows\\System32\\cmd.exe";
      process.env.USERPROFILE = "C:\\Users\\Alice";
      process.env.LOCALAPPDATA = "C:\\Users\\Alice\\AppData\\Local";
      process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";

      expect(WINDOWS_SAFE_ENV_VARS).toContain("SystemRoot");
      const windowsEnv = buildSanitizedEnv("win32");
      expect(windowsEnv.SystemRoot).toBe("C:\\Windows");
      expect(windowsEnv.COMSPEC).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(windowsEnv.USERPROFILE).toBe("C:\\Users\\Alice");
      expect(windowsEnv.LOCALAPPDATA).toBe("C:\\Users\\Alice\\AppData\\Local");
      expect(windowsEnv.PATHEXT).toBe(".COM;.EXE;.BAT;.CMD");

      const posixEnv = buildSanitizedEnv("linux");
      expect(posixEnv.SystemRoot).toBeUndefined();
      expect(posixEnv.COMSPEC).toBeUndefined();
      expect(posixEnv.USERPROFILE).toBeUndefined();
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value == null) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  test("prepends the Windows assistant binary directory when it sits beside the runtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "win-assistant-"));
    writeFileSync(join(dir, "assistant.exe"), "");
    try {
      const env = buildSanitizedEnv(
        "win32",
        { Path: "C:\\Windows\\System32" },
        { execPath: join(dir, "cadet-daemon.exe") },
      );
      expect(env.PATH).toBe(`${dir};C:\\Windows\\System32`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not invent a Windows assistant path when the sibling binary is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "win-no-assistant-"));
    try {
      const env = buildSanitizedEnv(
        "win32",
        { Path: "C:\\Windows\\System32" },
        { execPath: join(dir, "cadet-daemon.exe") },
      );
      expect(env.PATH).toBe("C:\\Windows\\System32");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prepends the posix assistant binary directory when it sits beside the runtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "posix-assistant-"));
    writeFileSync(join(dir, "assistant"), "");
    try {
      const env = buildSanitizedEnv(
        "linux",
        { PATH: "/usr/bin:/bin" },
        { execPath: join(dir, "cadet-daemon") },
      );
      expect(env.PATH).toBe(`${dir}:/usr/bin:/bin`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not prepend a posix assistant path when the sibling binary is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "posix-no-assistant-"));
    try {
      const env = buildSanitizedEnv(
        "linux",
        { PATH: "/usr/bin:/bin" },
        { execPath: join(dir, "cadet-daemon") },
      );
      expect(env.PATH).toBe("/usr/bin:/bin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matches Windows environment names case-insensitively", () => {
    const dir = mkdtempSync(join(tmpdir(), "win-case-insensitive-"));
    try {
      const windowsEnv = buildSanitizedEnv(
        "win32",
        {
          Path: "C:\\Windows\\System32;C:\\Program Files\\Cadet",
          systemroot: "C:\\Windows",
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
        },
        { execPath: join(dir, "cadet-daemon.exe") },
      );

      expect(windowsEnv.PATH).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32;C:\\Program Files\\Cadet",
      );
      expect(windowsEnv.SystemRoot).toBe("C:\\Windows");
      expect(windowsEnv.COMSPEC).toBe("C:\\Windows\\System32\\cmd.exe");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("seeds Windows system directories onto a minimal daemon PATH (sandbox shell regression)", () => {
    // Regression: the Windows daemon can be launched with a curated PATH that
    // omits System32\WindowsPowerShell\v1.0 — the only directory
    // powershell.exe lives in. The sandbox shell tool spawns bare
    // "powershell.exe", so every shell command failed with
    // `Executable not found in $PATH: "powershell.exe"`.
    const env = buildSanitizedEnv("win32", {
      Path: "C:\\Program Files\\Cadet\\cli\\0.12.6-x;C:\\Windows\\System32;C:\\Windows",
      SystemRoot: "C:\\WINDOWS",
    });

    expect(env.PATH).toContain("System32\\WindowsPowerShell\\v1.0");
    expect(env.PATH).toContain("C:\\WINDOWS\\System32");
    expect(env.PATH).toContain("C:\\WINDOWS\\System32\\Wbem");
  });
});

describe("safe-env PATH scrubbing", () => {
  let root: string;
  let shimDir: string;
  let realNodeDir: string;
  let emptyDir: string;

  beforeAll(() => {
    // Directly under a temp root, so it matches the shape Bun synthesizes.
    shimDir = mkdtempSync(join(tmpdir(), "bun-node-"));
    root = mkdtempSync(join(tmpdir(), "safe-env-path-"));
    realNodeDir = join(root, "real-bin");
    emptyDir = join(root, "empty-bin");
    mkdirSync(realNodeDir);
    mkdirSync(emptyDir);
    writeFileSync(join(realNodeDir, "node"), "", { mode: 0o755 });
  });

  afterAll(() => {
    rmSync(shimDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  test("drops Bun's synthesized node shim dir, keeping the rest in order", () => {
    const env = buildSanitizedEnv("linux", {
      PATH: `${shimDir}:${realNodeDir}:/usr/bin:/bin`,
    });

    expect(env.PATH).toBe(`${realNodeDir}:/usr/bin:/bin`);
  });

  test("keeps a similarly named directory outside the temp dir", () => {
    const env = buildSanitizedEnv("linux", {
      PATH: `${realNodeDir}:/home/assistant/bun-node-tools:/usr/bin`,
    });

    expect(env.PATH).toBe(
      `${realNodeDir}:/home/assistant/bun-node-tools:/usr/bin`,
    );
  });

  test("keeps the shim when it is the only node on PATH", () => {
    const env = buildSanitizedEnv("linux", {
      PATH: `${shimDir}:${emptyDir}`,
    });

    expect(env.PATH).toBe(`${shimDir}:${emptyDir}`);
  });
});

describe("docker-kata-apt-shims", () => {
  const scriptPath = join(
    import.meta.dir,
    "../../..",
    "docker-kata-apt-shims.sh",
  );
  const testRoots: string[] = [];

  afterEach(() => {
    for (const root of testRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function shimPath(dataRoot: string) {
    const { PATH } = buildSanitizedEnv("linux", {
      CADET_SANDBOX_RUNTIME: "kata",
      CADET_APT_DATA_ROOT: dataRoot,
      PATH: "/usr/bin",
    });
    const paths = PATH.split(":");
    const shims = join(dataRoot, ".host-shims");
    expect(paths).toContain(shims);
    expect(paths.indexOf(shims)).toBeLessThan(
      paths.indexOf(join(dataRoot, "usr/bin")),
    );
    return join(shims, "example-tool");
  }

  function writeExecutable(path: string, contents: string): void {
    writeFileSync(path, contents);
    chmodSync(path, 0o755);
  }

  function createDataRoot(): string {
    const dataRoot = mkdtempSync(join(tmpdir(), "kata-apt-shims-"));
    testRoots.push(dataRoot);
    for (const dir of [
      "usr/bin",
      "usr/sbin",
      "usr/games",
      "usr/local/bin",
      "usr/local/sbin",
      "var/lib/dpkg",
    ]) {
      mkdirSync(join(dataRoot, dir), { recursive: true });
    }
    writeFileSync(join(dataRoot, "var/lib/dpkg/status"), "unchanged\n");
    return dataRoot;
  }

  function refreshShims(dataRoot: string, pathPrefix?: string): void {
    execFileSync("/bin/sh", [scriptPath], {
      env: {
        ...process.env,
        PATH: pathPrefix
          ? `${pathPrefix}:${process.env.PATH ?? ""}`
          : process.env.PATH,
        CADET_APT_DATA_ROOT: dataRoot,
      },
    });
  }

  test.skipIf(process.platform !== "linux")(
    "refreshes a shim when a same-version reinstall retargets its trampoline",
    () => {
      const dataRoot = createDataRoot();

      const suffix = basename(dataRoot);
      const firstTarget = `/cadet-apt-shim-test/${suffix}-1`;
      const secondTarget = `/cadet-apt-shim-test/${suffix}-2`;
      const source = join(dataRoot, "usr/bin/example-tool");
      const shim = shimPath(dataRoot);

      for (const target of [firstTarget, secondTarget]) {
        const chrootTarget = `${dataRoot}${target}`;
        mkdirSync(join(chrootTarget, ".."), { recursive: true });
        writeExecutable(chrootTarget, "#!/bin/sh\nexit 0\n");
      }

      writeExecutable(source, `#!/bin/sh\nexec ${firstTarget} "$@"\n`);
      refreshShims(dataRoot);
      expect(readFileSync(shim, "utf8")).toContain(firstTarget);

      writeExecutable(source, `#!/bin/sh\nexec ${secondTarget} "$@"\n`);
      const fakeBin = join(dataRoot, "fake-bin");
      const failedOnce = join(dataRoot, "mv-failed-once");
      mkdirSync(fakeBin);
      writeExecutable(
        join(fakeBin, "mv"),
        `#!/bin/sh
if [ ! -e "${failedOnce}" ]; then
  touch "${failedOnce}"
  exit 91
fi
[ -f "$3" ] || exit 92
exec /bin/mv "$@"
`,
      );

      expect(() => refreshShims(dataRoot, fakeBin)).toThrow();
      expect(readFileSync(shim, "utf8")).toContain(firstTarget);
      refreshShims(dataRoot, fakeBin);

      const refreshedShim = readFileSync(shim, "utf8");
      expect(refreshedShim).toContain(secondTarget);
      expect(refreshedShim).not.toContain(firstTarget);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "ignores non-executable entries and refreshes when they become runnable",
    () => {
      const dataRoot = createDataRoot();
      const suffix = basename(dataRoot);
      const target = `/cadet-apt-shim-test/${suffix}`;
      const chrootTarget = `${dataRoot}${target}`;
      const lowerSource = join(dataRoot, "usr/sbin/example-tool");
      const higherSource = join(dataRoot, "usr/local/bin/example-tool");
      const shim = shimPath(dataRoot);

      mkdirSync(join(chrootTarget, ".."), { recursive: true });
      writeExecutable(chrootTarget, "#!/bin/sh\nexit 0\n");
      writeExecutable(lowerSource, `#!/bin/sh\nexec ${target} "$@"\n`);
      writeFileSync(higherSource, "#!/bin/sh\nexit 0\n", { mode: 0o644 });

      refreshShims(dataRoot);
      expect(readFileSync(shim, "utf8")).toContain(target);

      chmodSync(higherSource, 0o755);
      refreshShims(dataRoot);
      expect(existsSync(shim)).toBe(false);
    },
  );
});
