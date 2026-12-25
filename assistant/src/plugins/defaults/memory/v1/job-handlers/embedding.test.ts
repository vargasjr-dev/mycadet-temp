import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

const testDir = process.env.CADET_WORKSPACE_DIR!;

import { z } from "zod";

import { jsonObjectSchema } from "../../../../../__tests__/helpers/json-object-schema.js";
import { useMemoryCollection } from "../../../../../__tests__/helpers/qdrant-requests.js";
import { useMemorySecureKeyMap } from "../../../../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../../../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../../../../__tests__/requests-mock.js";
import { credentialKey } from "../../../../../security/credential-key.js";
const keys = useMemorySecureKeyMap();
const payloads: Record<string, unknown>[] = [];
useMemoryCollection({
  upsert(_name, body) {
    const { points } = z
      .object({ points: z.array(z.object({ payload: jsonObjectSchema })) })
      .parse(body);
    payloads.push(...points.map((p) => p.payload));
  },
});
const inputs: unknown[] = [];
import { resetDbForTesting } from "../../../../../__tests__/db-test-helpers.js";
import { getDb } from "../../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../../persistence/db-init.js";
import type { MemoryJob } from "../../../../../persistence/jobs-store.js";
import { mediaAssets } from "../../../../../persistence/schema/calls.js";
import { embedMediaJob } from "./embedding.js";

describe("embedMediaJob", () => {
  // initializeDb runs the full migration chain (hundreds of steps); under
  // parallel CI load it can exceed bun's default 5s hook timeout, so allow more.
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);

  beforeEach(async () => {
    payloads.length = 0;
    inputs.length = 0;
    keys.set(credentialKey("gemini", "api_key"), "test-key");
    setConfig("memory", {
      embeddings: { provider: "gemini" },
      qdrant: { vectorSize: 3 },
    });
    mockHttp().on(":embedContent", ({ body }) => {
      inputs.push(body);
      return { embedding: { values: [0.1, 0.2, 0.3] } };
    });
    resetDbForTesting();
    await initializeDb();
  }, 30_000);

  function makeJob(payload: Record<string, unknown>): MemoryJob {
    return {
      id: "job-1",
      type: "embed_media",
      payload,
      status: "running",
      attempts: 0,
      deferrals: 0,
      runAfter: 0,
      lastError: null,
      startedAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  test("skips when assetId is missing", async () => {
    await embedMediaJob(makeJob({}));
    expect(payloads).toHaveLength(0);
  });

  test("skips when asset is not found", async () => {
    await embedMediaJob(makeJob({ assetId: "nonexistent" }));
    expect(payloads).toHaveLength(0);
  });

  test("skips when asset status is not indexed", async () => {
    const db = getDb();
    const now = Date.now();
    // Create a temp file
    const filePath = join(testDir, "test-registered.png");
    writeFileSync(filePath, Buffer.from("fake image data"));

    db.insert(mediaAssets)
      .values({
        id: "asset-registered",
        title: "Test Image",
        filePath,
        mimeType: "image/png",
        durationSeconds: null,
        fileHash: "hash-registered",
        status: "registered",
        mediaType: "image",
        metadata: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await embedMediaJob(makeJob({ assetId: "asset-registered" }));
    expect(payloads).toHaveLength(0);
  });

  test("embeds indexed image asset with correct input type and target", async () => {
    const db = getDb();
    const now = Date.now();
    const filePath = join(testDir, "test-image.png");
    const imageData = Buffer.from("fake png data");
    writeFileSync(filePath, imageData);

    db.insert(mediaAssets)
      .values({
        id: "asset-image",
        title: "My Screenshot",
        filePath,
        mimeType: "image/png",
        durationSeconds: null,
        fileHash: "hash-image",
        status: "indexed",
        mediaType: "image",
        metadata: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await embedMediaJob(makeJob({ assetId: "asset-image" }));

    expect(payloads).toHaveLength(1);
    const call = payloads[0];
    expect(call.target_type).toBe("media");
    expect(call.target_id).toBe("asset-image");
    expect(inputs).toContainEqual({
      content: {
        parts: [
          {
            inline_data: {
              mime_type: "image/png",
              data: imageData.toString("base64"),
            },
          },
        ],
      },
    });
    expect(call).toMatchObject({
      created_at: now,
      kind: "image",
      subject: "My Screenshot",
    });
  });

  test("embeds indexed audio asset with correct modality", async () => {
    const db = getDb();
    const now = Date.now();
    const filePath = join(testDir, "test-audio.mp3");
    const audioData = Buffer.from("fake mp3 data");
    writeFileSync(filePath, audioData);

    db.insert(mediaAssets)
      .values({
        id: "asset-audio",
        title: "Podcast Episode",
        filePath,
        mimeType: "audio/mp3",
        durationSeconds: 120,
        fileHash: "hash-audio",
        status: "indexed",
        mediaType: "audio",
        metadata: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await embedMediaJob(makeJob({ assetId: "asset-audio" }));

    expect(payloads).toHaveLength(1);
    const call = payloads[0];
    expect(call.target_type).toBe("media");
    expect(call.target_id).toBe("asset-audio");
    expect(inputs).toContainEqual(
      expect.objectContaining({
        content: {
          parts: [
            {
              inline_data: expect.objectContaining({ mime_type: "audio/mp3" }),
            },
          ],
        },
      }),
    );
  });

  test("embeds indexed video asset with correct modality", async () => {
    const db = getDb();
    const now = Date.now();
    const filePath = join(testDir, "test-video.mp4");
    const videoData = Buffer.from("fake mp4 data");
    writeFileSync(filePath, videoData);

    db.insert(mediaAssets)
      .values({
        id: "asset-video",
        title: "Tutorial Video",
        filePath,
        mimeType: "video/mp4",
        durationSeconds: 300,
        fileHash: "hash-video",
        status: "indexed",
        mediaType: "video",
        metadata: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await embedMediaJob(makeJob({ assetId: "asset-video" }));

    expect(payloads).toHaveLength(1);
    const call = payloads[0];
    expect(call.target_type).toBe("media");
    expect(call.target_id).toBe("asset-video");
    expect(inputs).toContainEqual(
      expect.objectContaining({
        content: {
          parts: [
            {
              inline_data: expect.objectContaining({ mime_type: "video/mp4" }),
            },
          ],
        },
      }),
    );
  });
});
