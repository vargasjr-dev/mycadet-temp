import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { mock } from "bun:test";
import { type HatchDockerParams } from "./hatch";
import { type HatchBasetenParams } from "../baseten/hatch";
import { type HatchAssistantResult } from "../../operations/types";
import { hatchAssistant } from "../../operations/hatch";
import { existsSync } from "node:fs";
import { resolveLockfilePath } from "../../config";
import { readLockfile, saveLockfileAssistant } from "../../lockfile";
import { findAssistant } from "../../operations/lookup";

const hatchDockerMock = mock<
  (params: HatchDockerParams) => Promise<HatchAssistantResult>
>(async () => ({
  ok: true,
  assistant: {
    assistantId: "leg-entry",
    cloud: "docker",
    port: 7830,
    daemonPort: 7821,
  },
  ready: true,
  cookies: [],
}));
const realDockerHatch = { ...(await import("./hatch")) };
const realBasetenHatch = { ...(await import("../baseten/hatch")) };

mock.module("./hatch", () => ({
  ...realDockerHatch,
  hatchDocker: hatchDockerMock,
}));

const basetenMock = mock<
  (params: HatchBasetenParams) => Promise<HatchAssistantResult>
>(async () => ({
  ok: true,
  assistant: {
    assistantId: "baseten-entry",
    name: "sandbox-entry",
    cloud: "baseten",
    sandboxUrl: "https://sandbox.example.com",
    port: 7830,
  },
  ready: false,
  cookies: [],
}));
mock.module("../baseten/hatch", () => ({
  ...realBasetenHatch,
  hatchBaseten: basetenMock,
}));

afterAll(() => {
  mock.module("./hatch", () => realDockerHatch);
  mock.module("../baseten/hatch", () => realBasetenHatch);
});

let home: string;
const ENV_KEYS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "hatch-op-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    process.env[key] = path.join(home, key.toLowerCase());
  }
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("hatchAssistant", () => {
  test("the router refuses the remotes it does not cover yet", async () => {
    for (const remote of ["custom"]) {
      const result = await hatchAssistant({ remote });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.status).toBe(400);
      expect(result.error).toContain(remote);
    }
    expect(findAssistant("custom")).toBeNull();
    // The refusal still leaves the lockfile behind: an empty registry the
    // next hatch (or any writer) builds on.
    expect(existsSync(resolveLockfilePath())).toBe(true);
    expect(readLockfile().assistants).toEqual([]);
  });

  test("the baseten arm routes to the leg and maps the entry back", async () => {
    const result = await hatchAssistant({
      remote: "baseten",
      name: "sandbox-entry",
      version: "1.2.3",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assistant.assistantId).toBe("baseten-entry");
    // The sandbox wakes itself after the leg returns — the leg does not
    // confirm readiness, so the CLI's next-steps narration stays off.
    expect(result.ready).toBe(false);
    expect(basetenMock.mock.calls[0]?.[0]).toMatchObject({
      name: "sandbox-entry",
      version: "1.2.3",
    });
  });

  test("the docker arm routes to the leg and maps the entry back", async () => {
    const result = await hatchAssistant({
      remote: "docker",
      name: "leg-entry",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assistant.assistantId).toBe("leg-entry");
    expect(result.ready).toBe(true);
    expect(hatchDockerMock.mock.calls[0]?.[0]).toMatchObject({
      name: "leg-entry",
      watch: undefined,
      version: undefined,
    });
  });

  test("the docker arm passes the leg's structured failure through untouched", async () => {
    hatchDockerMock.mockImplementationOnce(async () => ({
      ok: false as const,
      status: 503,
      error: "docker daemon down",
      assistantId: "leg-entry",
    }));

    const result = await hatchAssistant({ remote: "docker" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(503);
    expect(result.error).toBe("docker daemon down");
    expect(result.assistantId).toBe("leg-entry");
  });

  test("the cloud arm without a token answers 401 before any network call", async () => {
    const result = await hatchAssistant({ remote: "cloud" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(401);
    expect(result.error).toContain("cadet login");
  });

  test("a duplicate local name answers 409 before anything starts", async () => {
    saveLockfileAssistant({
      assistantId: "hatch-op-dup",
      cloud: "local",
      instanceDir: path.join(home, "assistants", "hatch-op-dup"),
      port: 7830,
      daemonPort: 7821,
      cesPort: 7832,
    });
    const result = await hatchAssistant({
      remote: "local",
      name: "hatch-op-dup",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(result.error).toContain("already hatched");
    expect(result.assistantId).toBe("hatch-op-dup");
    // The pre-existing entry is untouched — no second allocation ran.
    expect(readLockfile().assistants).toHaveLength(1);
  });

  test("a duplicate docker name answers 409 before the docker leg runs", async () => {
    saveLockfileAssistant({
      assistantId: "hatch-op-dup",
      cloud: "docker",
      port: 7830,
    });
    const legCalls = hatchDockerMock.mock.calls.length;
    const result = await hatchAssistant({
      remote: "docker",
      name: "hatch-op-dup",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(hatchDockerMock.mock.calls.length).toBe(legCalls);
  });

  test("a duplicate baseten name answers 409 before the baseten leg runs", async () => {
    saveLockfileAssistant({
      assistantId: "hatch-op-dup",
      cloud: "docker",
      port: 7830,
    });
    const legCalls = basetenMock.mock.calls.length;
    const result = await hatchAssistant({
      remote: "baseten",
      name: "hatch-op-dup",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(basetenMock.mock.calls.length).toBe(legCalls);
  });

  test("a local hatch refuses a name a docker assistant already holds", async () => {
    saveLockfileAssistant({
      assistantId: "hatch-op-dup",
      cloud: "docker",
      port: 7830,
    });
    const result = await hatchAssistant({
      remote: "local",
      name: "hatch-op-dup",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(readLockfile().assistants[0]?.cloud).toBe("docker");
  });
});

// merged from packages/local-mode/src/remotes-docker-recreate.test.ts
describe("pullImage", () => {
  function fakePull(
    opts: {
      failFirstPullWith?: string;
      failAllPullsWith?: string;
    } = {},
  ) {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    let pulls = 0;
    const exec = async (cmd: string, args: string[] = []): Promise<void> => {
      calls.push({ cmd, args });
      if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") {
        // The daemon's inspect rejects a missing image — the pull path's
        // fast-exit must not trigger in this fake.
        throw new Error(`No such image: ${args[2] ?? ""}`);
      }
      if (cmd === "docker" && args[0] === "pull") {
        pulls++;
        if (opts.failAllPullsWith) throw new Error(opts.failAllPullsWith);
        if (opts.failFirstPullWith && pulls === 1) {
          throw new Error(opts.failFirstPullWith);
        }
      }
      // `docker logout` (and anything else) succeeds silently.
    };
    const ran = (sub: string): boolean =>
      calls.some((c) => c.cmd === "docker" && c.args[0] === sub);
    return { exec, ran };
  }

  test("pulls without touching stored credentials on success", async () => {
    const { exec, ran } = fakePull();

    await pullImage("mycadet/mycadet-assistant:v1", () => {}, exec);

    expect(ran("pull")).toBe(true);
    expect(ran("logout")).toBe(false);
  });

  test("clears stale Docker Hub credentials and retries once on an expired-token error", async () => {
    const { exec, ran } = fakePull({
      failFirstPullWith:
        "Error response from daemon: authentication required - personal access token is expired",
    });

    await pullImage("mycadet/mycadet-assistant:v1", () => {}, exec);

    expect(ran("logout")).toBe(true);
  });

  test("wraps the failure with actionable copy when the auth retry also fails", () => {
    const { exec } = fakePull({
      failAllPullsWith:
        "Error response from daemon: authentication required - personal access token is expired",
    });

    expect(
      pullImage("mycadet/mycadet-assistant:v1", () => {}, exec),
    ).rejects.toThrow("Failed to pull mycadet/mycadet-assistant:v1");
  });

  test("rethrows non-auth pull errors raw and never logs out", () => {
    const { exec, ran } = fakePull({
      failAllPullsWith:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
    });

    expect(
      pullImage("mycadet/mycadet-assistant:v1", () => {}, exec),
    ).rejects.toThrow("Cannot connect to the Docker daemon");
    expect(ran("logout")).toBe(false);
  });
});
