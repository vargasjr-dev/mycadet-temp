import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import * as execModule from "../../exec";
import * as hatch from "../docker/hatch";
import * as rootBackup from "../../root-backup";
import * as lockfile from "../../lockfile";
import * as lookup from "../../operations/lookup";
import * as hatchLock from "./hatch-lock";
import * as localHatch from "./hatch";
import { initializeDockerTeleportTarget } from "../docker/teleport";
import { initializeLocalTeleportTarget } from "./teleport";

import { afterEach, describe, mock } from "bun:test";

const ensureInstalled = spyOn(
  hatch,
  "ensureDockerInstalled",
).mockResolvedValue();
const pullImageSpy = spyOn(hatch, "pullImage").mockResolvedValue();
// `inspect` answers like a missing resource so the idempotent creates run.
const execSpy = spyOn(execModule, "exec").mockImplementation(
  async (_cmd: string, args: string[]) => {
    if (args?.[1] === "inspect") {
      throw new Error("No such object");
    }
    return { stdout: "", stderr: "" } as never;
  },
);
const dockerArchive = spyOn(
  rootBackup,
  "initializeRootArchive",
).mockResolvedValue();
const saveEntry = spyOn(lockfile, "saveLockfileAssistant").mockImplementation(
  (() => {}) as never,
);
beforeEach(() => {
  for (const spy of [dockerArchive, saveEntry]) {
    // The call-order assertions need clean records; the mocks stay bound.
    spy.mockClear();
  }
  execSpy.mockClear();
});
afterAll(() => {
  for (const spy of [
    ensureInstalled,
    pullImageSpy,
    execSpy,
    dockerArchive,
    saveEntry,
  ]) {
    spy.mockRestore();
  }
});

test("a fresh docker target initializes the volumes without creating containers", async () => {
  const entry = await initializeDockerTeleportTarget(
    "fresh-docker",
    "/backups/source-pre-teleport.tar.gz",
  );

  expect(entry.assistantId).toBe("fresh-docker");
  expect(entry.cloud).toBe("docker");
  const images = (entry as { containerInfo?: { assistantImage: string } })
    .containerInfo;
  expect(images?.assistantImage).toContain("assistant");
  expect(entry.hatchedAt).toBeDefined();

  const dockerArgs = execSpy.mock.calls.map((call) => call[1] as string[]);
  // The network and every volume are created idempotently...
  expect(dockerArgs.some((args) => args?.includes("network"))).toBe(true);
  expect(
    dockerArgs.filter((args) => args?.[0] === "volume" && args[1] === "create")
      .length,
  ).toBeGreaterThanOrEqual(6);
  // ...and the only `docker run` is the ownership chown — no service
  // container is ever created; the wake's recreate builds those.
  const runs = dockerArgs.filter((args) => args?.[0] === "run");
  expect(runs.length).toBe(1);
  expect(runs[0]).toContain("busybox");

  // The install happens before the entry persists: a failed install never
  // registers a half-initialized assistant.
  expect(dockerArchive).toHaveBeenCalledTimes(1);
  expect(saveEntry).toHaveBeenCalledTimes(1);
  expect(
    dockerArchive.mock.invocationCallOrder[0] <
      saveEntry.mock.invocationCallOrder[0],
  ).toBe(true);
});

test("a fresh local target installs the archive, then persists", async () => {
  const withLock = spyOn(hatchLock, "withLocalHatchLock").mockImplementation(
    async (action) => action(),
  );
  const placement = spyOn(
    localHatch,
    "allocateLocalPlacement",
  ).mockResolvedValue({
    instanceDir: "/instances/fresh-local",
    port: 7830,
    daemonPort: 7831,
    cesPort: 7832,
  } as never);
  let saved: { assistantId: string; hatchedAt?: string } | undefined;
  const findEntry = spyOn(lookup, "findAssistant").mockImplementation(
    () => (saved ?? null) as never,
  );
  const localArchive = spyOn(
    rootBackup,
    "initializeRootArchive",
  ).mockResolvedValue();
  const localSave = spyOn(lockfile, "saveLockfileAssistant").mockImplementation(
    ((e: { assistantId: string; hatchedAt?: string }) => {
      saved = e;
    }) as never,
  );

  try {
    const result = await initializeLocalTeleportTarget(
      "fresh-local",
      "/backups/source-pre-teleport.tar.gz",
    );

    expect(result.assistantId).toBe("fresh-local");
    expect(result.hatchedAt).toBeDefined();
    expect(withLock).toHaveBeenCalledTimes(1);
    expect(localArchive).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "fresh-local" }),
      "/backups/source-pre-teleport.tar.gz",
    );
    // Same order as the docker arm: data lands before the registration.
    expect(
      localArchive.mock.invocationCallOrder[0] <
        localSave.mock.invocationCallOrder[0],
    ).toBe(true);
  } finally {
    for (const spy of [
      withLock,
      placement,
      findEntry,
      localArchive,
      localSave,
    ]) {
      spy.mockRestore();
    }
  }
});

// merged from packages/local-mode/src/hatch-local-config-api.test.ts
/**
 * Pins the local hatch leg's config handoff: the provider the caller picked
 * reaches the assistant's public config API (`POST /v1/config/set`) after
 * wake — the same route the docker leg, the web client, and
 * `assistant config set` use. When this leg skipped the pick the daemon
 * booted on the schema's anthropic fallback and every send died 422 for a
 * connection the user never picked ("anthropic-personal has no API key
 * stored") while the fireworks key they did store sat unused.
 */

interface CapturedApply {
  gatewayUrl: string;
  bearerToken?: string;
  configValues: Record<string, string>;
}

let hatch_local_config_api__capturedApply: CapturedApply | undefined;

// Spread the actual module under the override — mocking without the spread
// replaces the whole module record for every file that runs later in the
// same bun test process.
const hatch_local_config_api__actualLocalWake = await import("./wake");
const hatch_local_config_api__actualHatchLock = {
  ...(await import("./hatch-lock")),
};
mock.module("./hatch-lock", () => ({
  ...hatch_local_config_api__actualHatchLock,
  withLocalHatchLock: <T>(action: () => Promise<T>) =>
    hatch_local_config_api__actualHatchLock.withLocalHatchLock(action, {
      lockPath: path.join(hatch_local_config_api__home, "local-hatch.lock"),
    }),
}));
const hatch_local_config_api__actualCommon = await import("./common");
const hatch_local_config_api__resolveSource = mock(
  (): string | undefined => "/source",
);
const hatch_local_config_api__installRuntime = mock<
  typeof hatch_local_config_api__actualCommon.ensureLocalRuntime
>(async (_entry, version) => ({ version, installDir: "/unused" }));
mock.module("./common", () => ({
  ...hatch_local_config_api__actualCommon,
  ensureLocalRuntime: hatch_local_config_api__installRuntime,
  localSourceCommandEntry: hatch_local_config_api__resolveSource,
}));

// The readyz seam: hatch's readiness wait polls the entry's gateway port, so
// the wake stub brings up a real HTTP server that answers ready there — the
// same contract the actual gateway serves.
let hatch_local_config_api__readyzServer:
  | ReturnType<typeof Bun.serve>
  | undefined;
const hatch_local_config_api__wakeMock = mock(async (entry: unknown) => {
  const port = (entry as { port?: number }).port;
  if (typeof port !== "number") throw new Error("no gateway port allocated");
  hatch_local_config_api__readyzServer = Bun.serve({
    port,
    fetch: (request) => {
      const url = new URL(request.url);
      return Response.json(url.pathname === "/readyz" ? { ready: true } : {});
    },
  });
  return { ok: true } as never;
});
mock.module("./wake", () => ({
  ...hatch_local_config_api__actualLocalWake,
  wakeLocal: hatch_local_config_api__wakeMock,
}));

const hatch_local_config_api__actualHatchConfig =
  await import("./hatch-config");
mock.module("./hatch-config", () => ({
  ...hatch_local_config_api__actualHatchConfig,
  applyHatchConfig: async (options: CapturedApply) => {
    hatch_local_config_api__capturedApply = options;
  },
}));

// Spread the actual modules under the overrides — other modules in the
// import graph need the exports this test doesn't touch.
const hatch_local_config_api__actualGuardianToken =
  await import("../../guardian-token");
mock.module("../../guardian-token", () => ({
  ...hatch_local_config_api__actualGuardianToken,
  // A valid-shaped token: the lease succeeding keeps the leg's post-hatch
  // steps instant (a failing lease retries with sleeps), and this test is
  // about the config handoff, not the lease.
  leaseGuardianToken: async () => ({
    guardianPrincipalId: "principal-test",
    accessToken: "test-token",
    accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
    refreshToken: "test-refresh",
    refreshTokenExpiresAt: "2099-01-01T00:00:00.000Z",
    refreshAfter: "2099-01-01T00:00:00.000Z",
    deviceId: "device-test",
    leasedAt: "2020-01-01T00:00:00.000Z",
  }),
}));

const hatch_local_config_api__actualProviderCredentials =
  await import("../../provider-credentials");
mock.module("../../provider-credentials", () => ({
  ...hatch_local_config_api__actualProviderCredentials,
  configureHatchProviderApiKey: async () => {},
}));

const hatch_local_config_api__actualCloudAuth =
  await import("../../cloud-auth");
mock.module("../../cloud-auth", () => ({
  ...hatch_local_config_api__actualCloudAuth,
  readCloudToken: () => null,
}));

const { hatchLocal } = await import("./hatch");

afterAll(() => {
  mock.module("./hatch-lock", () => hatch_local_config_api__actualHatchLock);
  mock.module("./common", () => hatch_local_config_api__actualCommon);
  mock.module("./wake", () => hatch_local_config_api__actualLocalWake);
  mock.module(
    "./hatch-config",
    () => hatch_local_config_api__actualHatchConfig,
  );
  mock.module(
    "../../guardian-token",
    () => hatch_local_config_api__actualGuardianToken,
  );
  mock.module(
    "../../provider-credentials",
    () => hatch_local_config_api__actualProviderCredentials,
  );
  mock.module(
    "../../cloud-auth",
    () => hatch_local_config_api__actualCloudAuth,
  );
});

let hatch_local_config_api__home: string;
const hatch_local_config_api__ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const;
const hatch_local_config_api__saved = new Map<string, string | undefined>();

beforeEach(() => {
  hatch_local_config_api__home = mkdtempSync(
    path.join(os.tmpdir(), "hatch-local-config-api-"),
  );
  for (const key of hatch_local_config_api__ENV_KEYS) {
    hatch_local_config_api__saved.set(key, process.env[key]);
    process.env[key] = path.join(
      hatch_local_config_api__home,
      key.toLowerCase(),
    );
  }
  hatch_local_config_api__resolveSource.mockReturnValue("/source");
  hatch_local_config_api__installRuntime.mockClear();
  hatch_local_config_api__wakeMock.mockClear();
});

afterEach(() => {
  hatch_local_config_api__readyzServer?.stop(true);
  hatch_local_config_api__readyzServer = undefined;
  for (const [key, value] of hatch_local_config_api__saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(hatch_local_config_api__home, { recursive: true, force: true });
});

describe("hatchLocal's config API handoff", () => {
  test("installs the release before waking when source is absent", async () => {
    const version = "0.13.0-dev.202611231907.2f27f95";
    const savedVersion = process.env.APP_VERSION;
    hatch_local_config_api__resolveSource.mockReturnValue(undefined);
    hatch_local_config_api__installRuntime.mockImplementationOnce(async () => {
      expect(hatch_local_config_api__wakeMock).not.toHaveBeenCalled();
      return { version, installDir: "/unused" };
    });
    try {
      expect((await hatchLocal({ name: "packaged-probe", version })).ok).toBe(
        true,
      );
      expect(hatch_local_config_api__installRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ assistantId: "packaged-probe" }),
        version,
      );
      expect(hatch_local_config_api__wakeMock).toHaveBeenCalledTimes(1);
    } finally {
      if (savedVersion === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = savedVersion;
    }
  });

  test("an install failure is reported before startup", async () => {
    hatch_local_config_api__resolveSource.mockReturnValue(undefined);
    hatch_local_config_api__installRuntime.mockRejectedValueOnce(
      new Error("Runtime package unavailable"),
    );
    expect(await hatchLocal({ name: "failed-install" })).toMatchObject({
      ok: false,
      error: "Runtime package unavailable",
    });
    expect(hatch_local_config_api__wakeMock).not.toHaveBeenCalled();
  });

  test("the picked provider rides the config API as llm.default.provider", async () => {
    const result = await hatchLocal({
      name: "config-api-probe",
      provider: "fireworks",
      reporter: {
        progress: () => {},
        log: () => {},
        warn: () => {},
        error: () => {},
      },
    });
    expect(result.ok).toBe(true);
    expect(hatch_local_config_api__installRuntime).not.toHaveBeenCalled();
    expect(hatch_local_config_api__capturedApply).toBeDefined();
    expect(hatch_local_config_api__capturedApply?.bearerToken).toBe(
      "test-token",
    );
    expect(hatch_local_config_api__capturedApply?.gatewayUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+$/,
    );
    expect(hatch_local_config_api__capturedApply?.configValues).toMatchObject({
      "llm.default.provider": "fireworks",
    });
  });
});
