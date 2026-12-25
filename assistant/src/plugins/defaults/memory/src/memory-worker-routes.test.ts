import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../../../__tests__/helpers/json-object-schema.js";
import { useWorkerProcess } from "../../../../__tests__/helpers/worker-process.js";
import { getMemoryWorkerPidPath } from "../../../../util/layout.js";

const worker = useWorkerProcess(getMemoryWorkerPidPath);
import { useMemorySecureKeys } from "../../../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { clearEmbeddingBackendCache } from "../../../../persistence/embeddings/embedding-backend.js";
import { credentialKey } from "../../../../security/credential-key.js";
function configure(provider: string, baseUrl?: string) {
  setConfig("memory", { embeddings: { provider, baseUrl } });
}

const { ROUTES, embeddingStatusSchema } =
  await import("./memory-worker-routes.js");

function handler(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return async () => jsonObjectSchema.parse(await route.handler({}));
}

beforeEach(() => {
  clearEmbeddingBackendCache();
  useMemorySecureKeys({ [credentialKey("openai", "api_key")]: "test" });
  configure("openai");
});

describe("memory_worker_start", () => {
  test("spawns as a daemon child and returns the PID", async () => {
    const res = await handler("memory_worker_start")();

    expect(worker.launches.map((c) => c.detached)).toEqual([false]);
    expect(res).toEqual({
      pid: worker.pid,
      alreadyRunning: false,
      pidPath: getMemoryWorkerPidPath(),
    });
  });

  test("reports an already-running worker without re-spawning", async () => {
    worker.running();

    const res = await handler("memory_worker_start")();

    expect(res).toMatchObject({ pid: worker.pid, alreadyRunning: true });
    expect(worker.launches).toHaveLength(0);
  });

  test("throws when the spawn fails", async () => {
    worker.exitEarly();

    await expect(handler("memory_worker_start")()).rejects.toThrow(
      "exited during startup",
    );
  });
});

describe("memory_worker_stop", () => {
  test("reports a signalled running worker", async () => {
    worker.running();

    const res = await handler("memory_worker_stop")();
    expect(worker.signals).toEqual(["SIGTERM"]);

    expect(res).toEqual({ workerWasRunning: true, pid: worker.pid });
  });

  test("succeeds when no worker is running", async () => {
    const res = await handler("memory_worker_stop")();

    expect(res).toEqual({ workerWasRunning: false });
  });
});

describe("memory_worker_status", () => {
  test("reports a running worker with its PID and a resolved embedding backend", async () => {
    worker.running();

    const res = await handler("memory_worker_status")();

    expect(res).toEqual({
      status: "running",
      pid: worker.pid,
      embedding: {
        enabled: true,
        degraded: false,
        provider: "openai",
        model: "text-embedding-3-small",
        reason: null,
      },
    });
  });

  test("reports not_running when the worker process is absent", async () => {
    const res = await handler("memory_worker_status")();

    expect(res).toMatchObject({ status: "not_running" });
  });

  test("surfaces the local embedding backend (the default non-cloud provider)", async () => {
    configure("local");

    const res = await handler("memory_worker_status")();

    expect(res).toMatchObject({
      embedding: { degraded: false, provider: "local" },
    });
    // The wire value "local" must satisfy the documented response contract.
    expect(
      embeddingStatusSchema.safeParse(
        z.looseObject({ embedding: z.unknown() }).parse(res).embedding,
      ).success,
    ).toBe(true);
  });

  test("accepts custom as a documented embedding provider on the wire", async () => {
    configure("custom", "https://example.test");

    const res = await handler("memory_worker_status")();

    expect(res).toMatchObject({
      embedding: { provider: "custom" },
    });
    expect(
      embeddingStatusSchema.safeParse(
        z.looseObject({ embedding: z.unknown() }).parse(res).embedding,
      ).success,
    ).toBe(true);
  });

  test("surfaces a degraded embedding backend with a reason when none is configured", async () => {
    configure("custom");

    const res = await handler("memory_worker_status")();

    expect(res).toMatchObject({
      embedding: {
        enabled: true,
        degraded: true,
        provider: null,
        model: null,
        reason: expect.stringContaining("baseUrl"),
      },
    });
  });
});
