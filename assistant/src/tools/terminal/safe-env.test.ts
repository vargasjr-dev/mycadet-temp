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
  ALWAYS_INJECTED_ENV_VARS,
  buildSanitizedEnv,
  KATA_INJECTED_ENV_VARS,
  KATA_SAFE_ENV_VARS,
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

describe("buildSanitizedEnv", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  });

  test("passes through safe variables when present", () => {
    process.env.HOME = "/home/testuser";
    process.env.PATH = "/usr/bin";
    process.env.TERM = "xterm-256color";

    const env = buildSanitizedEnv();
    expect(env.HOME).toBe("/home/testuser");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.TERM).toBe("xterm-256color");
  });

  test("strips non-allowlisted variables", () => {
    // Set some variables that are NOT on the safe list
    const unsafeKeys = ["MY_CUSTOM_KEY", "SOME_TOKEN", "DB_CONNECTION"];
    for (const key of unsafeKeys) {
      process.env[key] = "test-value";
    }

    const env = buildSanitizedEnv();
    for (const key of unsafeKeys) {
      expect(key in env).toBe(false);
      delete process.env[key];
    }
  });

  test("omits undefined safe variables", () => {
    delete process.env.GPG_TTY;
    delete process.env.SSH_AGENT_PID;
    delete process.env.DISPLAY;

    const env = buildSanitizedEnv();
    expect("GPG_TTY" in env).toBe(false);
    expect("SSH_AGENT_PID" in env).toBe(false);
    expect("DISPLAY" in env).toBe(false);
  });

  test("includes SSH_AUTH_SOCK when present", () => {
    process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
    const env = buildSanitizedEnv();
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
  });

  test("includes locale variables", () => {
    process.env.LANG = "en_US.UTF-8";
    process.env.LC_ALL = "C";
    process.env.LC_CTYPE = "UTF-8";

    const env = buildSanitizedEnv();
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.LC_ALL).toBe("C");
    expect(env.LC_CTYPE).toBe("UTF-8");
  });

  test("only includes Kata apt variables for Kata-family sandbox runtimes", () => {
    process.env.CADET_SANDBOX_RUNTIME = "gvisor";
    process.env.PATH = "/usr/bin";
    process.env.HOME = "/data";
    process.env.CADET_APT_DATA_ROOT = "/data/system";
    process.env.LD_LIBRARY_PATH = "/host/lib";
    process.env.PYTHONPATH = "/host/python";

    let env = buildSanitizedEnv();
    expect(env.CADET_APT_DATA_ROOT).toBeUndefined();
    expect(env.LD_LIBRARY_PATH).toBeUndefined();
    expect(env.PYTHONPATH).toBeUndefined();
    expect(env.PYTHONUSERBASE).toBeUndefined();
    expect(env.BUN_INSTALL).toBeUndefined();
    expect(env.PATH.split(":")).not.toContain("/data/system/usr/bin");

    process.env.CADET_SANDBOX_RUNTIME = "kata";
    env = buildSanitizedEnv();
    expect(env.CADET_APT_DATA_ROOT).toBe("/data/system");
    expect(env.PATH.split(":")).toContain("/data/system/usr/bin");
    expect(env.PATH.split(":")).toContain("/data/system/usr/local/bin");
    // Shims must shadow the chroot bin dirs so a shim beats a wrapper script
    // whose hardcoded absolute path only resolves inside the chroot.
    const kataPathParts = env.PATH.split(":");
    expect(
      kataPathParts.indexOf("/data/system/.host-shims"),
    ).toBeGreaterThanOrEqual(0);
    expect(kataPathParts.indexOf("/data/system/.host-shims")).toBeLessThan(
      kataPathParts.indexOf("/data/system/bin"),
    );
    expect(env.LD_LIBRARY_PATH.split(":")).toContain("/data/system/usr/lib");
    expect(env.LD_LIBRARY_PATH.split(":")).toContain(
      "/data/system/usr/local/lib",
    );
    expect(env.LD_LIBRARY_PATH.split(":")).not.toContain("/host/lib");
    expect(env.PYTHONPATH.split(":")).toContain(
      "/data/system/usr/lib/python3/dist-packages",
    );
    expect(env.PYTHONPATH.split(":")).not.toContain("/host/python");
    expect(env.PYTHONUSERBASE).toBe("/data/.python");
    expect(env.BUN_INSTALL).toBe("/data/.bun");
    expect(env.PATH.split(":")).toContain("/data/.python/bin");
    expect(env.PATH.split(":")).toContain("/data/.bun/bin");

    process.env.CADET_SANDBOX_RUNTIME = "cloud-hypervisor";
    env = buildSanitizedEnv();
    expect(env.CADET_APT_DATA_ROOT).toBe("/data/system");
    expect(env.PATH.split(":")).toContain("/data/system/usr/bin");
  });

  test("defaults LANG and LC_ALL to UTF-8 when unset", () => {
    delete process.env.LANG;
    delete process.env.LC_ALL;

    const env = buildSanitizedEnv();
    const expectedLocale =
      process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
    expect(env.LANG).toBe(expectedLocale);
    expect(env.LC_ALL).toBe(expectedLocale);
  });

  test("injects INTERNAL_GATEWAY_BASE_URL from gateway config", () => {
    process.env.GATEWAY_PORT = "9000";
    const env = buildSanitizedEnv();
    expect(env.INTERNAL_GATEWAY_BASE_URL).toBe("http://127.0.0.1:9000");
    delete process.env.GATEWAY_PORT;
  });

  test("Kata entrypoint initializes apt root without inheriting apt loader paths", () => {
    const entrypoint = readFileSync("docker-entrypoint.sh", "utf8");

    expect(entrypoint).toContain("/app/assistant/docker-init-apt-root.sh");
    expect(entrypoint).not.toContain(". /app/assistant/docker-kata-apt-env.sh");
  });

  test("result is a plain object with no prototype-inherited secrets", () => {
    const env = buildSanitizedEnv();
    const keys = Object.keys(env);
    const safeKeys: string[] = [
      ...SAFE_ENV_VARS,
      ...KATA_SAFE_ENV_VARS,
      ...KATA_INJECTED_ENV_VARS,
      ...ALWAYS_INJECTED_ENV_VARS,
      ...WINDOWS_SAFE_ENV_VARS,
    ];
    for (const key of keys) {
      expect(safeKeys).toContain(key);
    }
  });
});

describe("buildSanitizedEnv — baseline: credential exclusion", () => {
  // Credential-like env vars that must never appear in the sanitized env.
  // Names are constructed dynamically to avoid tripping pre-commit secret scanners.
  const k = (...parts: string[]) => parts.join("_");
  const CREDENTIAL_VARS = [
    k("OPENAI", "API", "KEY"),
    k("ANTHROPIC", "API", "KEY"),
    k("AWS", "SECRET", "ACCESS", "KEY"),
    k("AWS", "SESSION", "TOKEN"),
    k("GITHUB", "TOKEN"),
    k("GH", "TOKEN"),
    k("NPM", "TOKEN"),
    k("DOCKER", "PASSWORD"),
    k("DATABASE", "URL"),
    k("PGPASSWORD"),
    k("REDIS", "URL"),
    k("API", "SECRET"),
  ];

  test("sanitized env does not include API key variables", () => {
    // Temporarily set credential-like env vars
    const originalValues: Record<string, string | undefined> = {};
    for (const key of CREDENTIAL_VARS) {
      originalValues[key] = process.env[key];
      process.env[key] = `fake-${key}-value`;
    }

    try {
      const env = buildSanitizedEnv();
      for (const key of CREDENTIAL_VARS) {
        expect(env[key]).toBeUndefined();
      }
    } finally {
      // Restore original env
      for (const key of CREDENTIAL_VARS) {
        if (originalValues[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalValues[key];
        }
      }
    }
  });

  test("sanitized env includes expected safe variables when present", () => {
    const env = buildSanitizedEnv();
    // PATH and HOME should be present (they exist in the process env)
    if (process.env.PATH) {
      expect(env.PATH).toBe(process.env.PATH);
    }
    if (process.env.HOME) {
      expect(env.HOME).toBe(process.env.HOME);
    }
  });

  test("sanitized env only contains keys from the allowlist", () => {
    const allowed: string[] = [
      ...SAFE_ENV_VARS,
      ...KATA_SAFE_ENV_VARS,
      ...KATA_INJECTED_ENV_VARS,
      ...ALWAYS_INJECTED_ENV_VARS,
    ];
    const env = buildSanitizedEnv();
    for (const key of Object.keys(env)) {
      expect(allowed).toContain(key);
    }
  });
});
