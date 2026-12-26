import { describe, expect, test } from "bun:test";

import { useCompletedMigrations } from "../../__tests__/helpers/completed-migrations.js";
import { createStreamingEntry, storeAudio } from "../../calls/audio-store.js";
import { requestRuntime } from "../__tests__/runtime-request.js";

useCompletedMigrations();

describe("GET /v1/audio/:audioId", () => {
  test("serves buffered audio without a forwarded identity", async () => {
    const bytes = Buffer.from([0, 1, 255]);
    const id = storeAudio(bytes, "mp3");
    const response = await requestRuntime(`/v1/audio/${id}`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(response.headers.get("content-length")).toBe("3");
    expect(await response.bytes()).toEqual(new Uint8Array(bytes));
  });

  test("streams existing and subsequent chunks without a fixed length", async () => {
    const audio = createStreamingEntry("wav");
    audio.push(new Uint8Array([1, 2]));
    const response = await requestRuntime(`/v1/audio/${audio.audioId}`);
    const reader = response.body!.getReader();
    const first = await reader.read();
    audio.push(new Uint8Array([3]));
    audio.finalize();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(response.headers.has("content-length")).toBe(false);
    expect(first.value).toEqual(new Uint8Array([1, 2]));
    expect((await reader.read()).value).toEqual(new Uint8Array([3]));
    expect((await reader.read()).done).toBe(true);
  });

  test("returns a route error for missing audio", async () => {
    const response = await requestRuntime("/v1/audio/missing");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "NOT_FOUND", message: "Audio not found" },
    });
  });

  test("only the versioned GET is public", async () => {
    const id = storeAudio(Buffer.from([1]), "wav");
    for (const path of [
      `/audio/${id}`,
      `/v1/audio/${id}/`,
      "/v1/audio",
      "/v1/conversations",
    ]) {
      expect((await requestRuntime(path)).status).toBe(401);
    }
    const response = await requestRuntime(`/v1/audio/${id}`, {
      method: "POST",
    });
    expect(response.status).toBe(401);
  });
});
