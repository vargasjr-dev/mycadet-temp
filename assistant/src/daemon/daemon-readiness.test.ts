import { createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { actorIdentityHeaders } from "../runtime/__tests__/runtime-ws-test-utils.js";
import { RuntimeHttpServer } from "../runtime/http-server.js";
import { APP_VERSION } from "../version.js";
import {
  beginStartup,
  finishMigrations,
  getDbMigrationReadiness,
  isDbMigrationGateBypassed,
  isStartupComplete,
  resetReadinessForTest,
  setDbMigrating,
  setDbMigrationFailed,
  setStartupComplete,
} from "./daemon-readiness.js";

describe("daemon-readiness", () => {
  beforeEach(() => {
    resetReadinessForTest();
  });

  afterEach(() => {
    resetReadinessForTest();
  });

  test("defaults to DB ready outside lifecycle", () => {
    expect(getDbMigrationReadiness().state).toBe("ready");
    expect(isStartupComplete()).toBe(false);
  });

  test("starting the daemon closes the gate before migrations begin", () => {
    beginStartup();
    finishMigrations();
    expect(getDbMigrationReadiness()).toEqual({ state: "not_started" });
    setDbMigrating();
    expect(getDbMigrationReadiness()).toEqual({ state: "running" });
  });

  test("database access opens before the remaining startup tasks finish", () => {
    setDbMigrating();
    finishMigrations();
    expect(getDbMigrationReadiness().state).toBe("ready");
    expect(isStartupComplete()).toBe(false);
  });

  test("a degraded startup preserves migration failure details and repair access", () => {
    setDbMigrating();
    setDbMigrationFailed(new Error("schema mismatch"));
    finishMigrations();
    setStartupComplete();

    expect(isStartupComplete()).toBe(true);
    expect(getDbMigrationReadiness()).toMatchObject({
      state: "failed",
      error: "schema mismatch",
    });
    expect(isDbMigrationGateBypassed("admin/rollback-migrations")).toBe(true);
  });

  test("setStartupComplete latches startup state", () => {
    expect(isStartupComplete()).toBe(false);
    setStartupComplete();
    expect(isStartupComplete()).toBe(true);
  });

  test("setStartupComplete is monotonic", () => {
    setStartupComplete();
    setStartupComplete();
    expect(isStartupComplete()).toBe(true);
  });

  test("resetReadinessForTest restores default readiness", () => {
    setDbMigrating();
    setStartupComplete();
    resetReadinessForTest();
    expect(getDbMigrationReadiness().state).toBe("ready");
    expect(isStartupComplete()).toBe(false);
  });

  test("setDbMigrationFailed records failed and deferred step details", () => {
    setDbMigrationFailed(new Error("boom"), {
      failedMigrations: [{ name: "flakyStep", error: "transient failure" }],
      deferredMigrations: [{ name: "dependentStep", missing: ["flakyStep"] }],
      validationError: "schema mismatch",
    });
    const readiness = getDbMigrationReadiness();
    expect(readiness).toMatchObject({
      state: "failed",
      error: "boom",
      failedMigrations: [{ name: "flakyStep", error: "transient failure" }],
      deferredMigrations: [{ name: "dependentStep", missing: ["flakyStep"] }],
      validationError: "schema mismatch",
    });
  });

  test("debug/database bypasses the migration gate in every unready state", () => {
    setDbMigrating();
    expect(isDbMigrationGateBypassed("debug/database")).toBe(true);
    expect(isDbMigrationGateBypassed("debug_database")).toBe(true);
    expect(isDbMigrationGateBypassed("conversations")).toBe(false);

    setDbMigrationFailed(new Error("boom"));
    expect(isDbMigrationGateBypassed("debug/database")).toBe(true);
    expect(isDbMigrationGateBypassed("debug_database")).toBe(true);
    expect(isDbMigrationGateBypassed("conversations")).toBe(false);
  });
});

describe("DB migration readiness HTTP gate", () => {
  let server: RuntimeHttpServer | null = null;
  let port = 0;

  beforeEach(() => {
    resetReadinessForTest();
  });

  afterEach(async () => {
    await server?.stop();
    server = null;
    resetReadinessForTest();
  });

  test("before migrations the daemon reports not_started and refuses database work", async () => {
    beginStartup();
    await startServer();
    const probe = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(probe.status).toBe(200);
    expect(await probe.json()).toMatchObject({
      ready: false,
      dbMigrations: {
        ready: false,
        state: "not_started",
        reason: "db_migrations_not_started",
      },
    });
    const response = await fetch(url("/conversations"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      reason: "db_migrations_not_started",
    });
  });

  test("returns 503 for DB-backed API routes while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(url("/conversations"));
    expect(response.status).toBe(503);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("continues serving detailed health while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(url("/health"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.status).toBe("MIGRATING");
    expect(body.reason).toBe("db_migrations_running");
    expect(body.dbMigrations).toMatchObject({ state: "running", ready: false });
  });

  test("continues serving healthz while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(response.status).toBe(200);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body).toEqual({ status: "ok", version: APP_VERSION });
  });

  test("continues serving readyz while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(`http://127.0.0.1:${port}/readyz`);
    // 200 keeps the k8s pod in service; the body reports the real state.
    expect(response.status).toBe(200);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.status).toBe("migrating");
    expect(body.ready).toBe(false);
    expect(body.dbMigrations).toMatchObject({ state: "running", ready: false });
  });

  test("allows the migration-repair surface only in the failed state", async () => {
    // While migrations RUN, rollback stays gated (it would race the runner).
    setDbMigrating();
    await startServer();

    let response = await fetch(url("/admin/rollback-migrations"), {
      method: "POST",
    });
    expect(response.status).toBe(503);
    let body = jsonObjectSchema.parse(await response.json());
    expect(body.reason).toBe("db_migrations_running");

    // In the terminal FAILED state the repair surface passes the migration
    // gate (the request proceeds to auth — anything but the gate's 503 body).
    setDbMigrationFailed(new Error("boom"));
    response = await fetch(url("/admin/rollback-migrations"), {
      method: "POST",
    });
    body = jsonObjectSchema.parse(await response.json().catch(() => ({})));
    expect(body.reason).not.toBe("db_migrations_failed");

    // Non-repair routes stay gated in the failed state.
    response = await fetch(url("/conversations"));
    expect(response.status).toBe(503);
    body = jsonObjectSchema.parse(await response.json());
    expect(body.reason).toBe("db_migrations_failed");
  });

  test("continues serving debug/database while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(url("/debug/database"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.state).toBe("running");
    expect(body.reason).toBe("db_migrations_running");
    expect(body.failed).toEqual([]);
    expect(body.deferred).toEqual([]);
  });

  test("continues serving debug/database when migrations have failed", async () => {
    setDbMigrationFailed(new Error("boom"), {
      failedMigrations: [{ name: "flakyStep", error: "transient failure" }],
      deferredMigrations: [{ name: "dependentStep", missing: ["flakyStep"] }],
      validationError: "schema mismatch",
    });
    await startServer();

    const response = await fetch(url("/debug/database"), {
      headers: actorIdentityHeaders,
    });
    expect(response.status).toBe(200);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.state).toBe("failed");
    expect(body.reason).toBe("db_migrations_failed");
    expect(body.error).toBe("boom");
    expect(body.failed).toEqual([
      { name: "flakyStep", error: "transient failure" },
    ]);
    expect(body.deferred).toEqual([
      { name: "dependentStep", missing: ["flakyStep"] },
    ]);
    expect(body.validationError).toBe("schema mismatch");

    const conversations = await fetch(url("/conversations"));
    expect(conversations.status).toBe(503);
  });

  test("blocks config schema while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(url("/config/schema"));
    expect(response.status).toBe(503);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("returns 503 for Twilio webhooks before validation while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(url("/calls/twilio/voice-webhook"), {
      method: "POST",
    });
    expect(response.status).toBe(503);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  test("returns 503 for shared pages while migrations are running", async () => {
    setDbMigrating();
    await startServer();

    const response = await fetch(`http://127.0.0.1:${port}/pages/app-123`);
    expect(response.status).toBe(503);

    const body = jsonObjectSchema.parse(await response.json());
    expect(body.ready).toBe(false);
    expect(body.reason).toBe("db_migrations_running");
  });

  async function startServer(): Promise<void> {
    server = new RuntimeHttpServer({ port: await getFreePort() });
    await server.start();
    port = server.actualPort;
  }

  function url(pathname: string): string {
    if (!server) {
      throw new Error("server not started");
    }
    return `http://127.0.0.1:${port}/v1${pathname}`;
  }
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("Failed to allocate free port"));
        }
      });
    });
  });
}
