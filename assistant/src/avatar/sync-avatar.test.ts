import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { AvatarState } from "@mycadet/avatar-manifest";
import { NOTIFICATION_AVATAR_SPEC_VERSION } from "@mycadet/avatar-manifest/notification-avatar";
import { z } from "zod";

import { useCloudIdentity } from "../__tests__/helpers/cloud.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { getAvatarImagePath } from "../util/layout.js";
import { readManifest, writeManifest } from "./avatar-manifest.js";
import { readContainedAvatarRaster } from "./ensure-raster.js";
import {
  __resetResvgCacheForTests,
  __setResvgCacheForTests,
  getResvg,
  isResvgAvailable,
} from "./resvg-lazy.js";
import {
  _resetSyncAvatarStateForTests,
  AVATAR_SYNC_KEY_TTL_MS,
  syncAvatarToCloud,
} from "./sync-avatar.js";

const seedCloud = useCloudIdentity();
const nativeRenderer = isResvgAvailable() ? getResvg() : null;
let lastResvgSvg = "";
let renderFails = false;
let oversizedOutput = false;
function enableRenderer() {
  if (!nativeRenderer) {
    throw new Error("Native renderer unavailable");
  }
  class Renderer extends nativeRenderer {
    constructor(...args: ConstructorParameters<ReturnType<typeof getResvg>>) {
      super(...args);
      lastResvgSvg = String(args[0]);
    }
    override render() {
      if (renderFails) {
        throw new Error("the rasterizer gave up");
      }
      const image = super.render();
      if (oversizedOutput) {
        image.asPng = () => OVERSIZED;
      }
      return image;
    }
  }
  __setResvgCacheForTests({ available: true, Resvg: Renderer });
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The versioned key a removal records; the legacy one carried no version. */
const REMOVAL_KEY = `none:${NOTIFICATION_AVATAR_SPEC_VERSION}`;
/** That legacy key, scoped to the destination the default client names. */
const LEGACY_REMOVAL_KEY = "https://platform.a|asst-1|none";

/** A 4x4 PNG of one red (#c81e1e), so an accent can be read out of it. */
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWM4ISf3HxkzkC4AAEG4IDHG8wOiAAAAAElFTkSuQmCC",
  "base64",
);
/** The disc fill `#c81e1e` mixes into, so a neutral fallback cannot pass. */
const RED_DISC_HEX = "#F7E0E0";

/** Small PNG-signed raster whose tail makes the bytes distinguishable. */
function png(label: string): Buffer {
  return Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from(`png-${label}`)]);
}

/** Just over the 256 KB upload cap, with a PNG signature. */
const OVERSIZED = withMagic(PNG_MAGIC);
const OVERSIZED_JPEG = withMagic([0xff, 0xd8, 0xff, 0xe0]);
const OVERSIZED_WEBP = withMagic([
  0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
]);

function withMagic(magic: number[]): Buffer<ArrayBuffer> {
  const buf = Buffer.alloc(256 * 1024 + 1);
  Buffer.from(magic).copy(buf);
  return buf;
}

const dir = mkdtempSync(join(tmpdir(), "sync-avatar-test-"));
const workspaceDir = join(dir, "workspace");
const avatarDir = join(workspaceDir, "data", "avatar");
// The sync state lives at the cadet root (the workspace's parent).
const syncStatePath = join(dir, "platform-sync", "avatar.json");
const prevWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
process.env.CADET_WORKSPACE_DIR = workspaceDir;
afterAll(() => {
  __resetResvgCacheForTests();
  if (prevWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = prevWorkspaceDir;
  }
  rmSync(dir, { recursive: true, force: true });
});

function writeRaster(bytes: Buffer) {
  writeFileSync(getAvatarImagePath(), bytes);
}

function imageState(etag: string): AvatarState {
  return {
    kind: "image",
    traits: null,
    source: "upload",
    image: { updatedAt: "2026-01-01T00:00:00.000Z", etag },
    accent: null,
  };
}

function characterState(): AvatarState {
  return {
    kind: "character",
    traits: { bodyShape: "blob", eyeStyle: "curious", color: "green" },
    source: "builder",
    image: null,
    accent: null,
  };
}

const NONE: AvatarState = {
  kind: "none",
  traits: null,
  source: null,
  image: null,
  accent: null,
};

interface Patch {
  path: string;
  body: {
    avatar_base64: string | null;
    notification_avatar_base64?: string | null;
  };
}

let patches: Patch[];
let respond: () => Response;

function capturePatches() {
  mockHttp().on({ method: "PATCH" }, ({ url, body }) => {
    patches.push({
      path: new URL(url).pathname,
      body: z
        .object({
          avatar_base64: z.string().nullable(),
          notification_avatar_base64: z.string().nullable().optional(),
        })
        .passthrough()
        .parse(body),
    });
    return respond();
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("syncAvatarToCloud", () => {
  beforeEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(join(dir, "platform-sync"), { recursive: true, force: true });
    mkdirSync(avatarDir, { recursive: true });
    _resetSyncAvatarStateForTests();
    patches = [];

    respond = () => new Response("{}", { status: 200 });
    seedCloud();
    capturePatches();
    __setResvgCacheForTests({
      available: false,
      error: new Error("no renderer"),
    });
    oversizedOutput = false;
    lastResvgSvg = "";
    renderFails = false;
    writeManifest(imageState("etag-a"));
    writeRaster(png("a"));
  });

  test("PATCHes the base64 raster once and dedups an unchanged etag", async () => {
    syncAvatarToCloud();
    await settle();
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0].path).toBe("/v1/assistants/asst-1/");
    expect(patches[0].body).toEqual({
      avatar_base64: png("a").toString("base64"),
    });
  });

  test("a changed etag re-sends", async () => {
    syncAvatarToCloud();
    await settle();
    writeManifest(imageState("etag-b"));
    writeRaster(png("bb"));
    syncAvatarToCloud();
    await settle();

    expect(patches.map((p) => p.body.avatar_base64)).toEqual([
      png("a").toString("base64"),
      png("bb").toString("base64"),
    ]);
  });

  test("a raster overwritten in place re-sends without a manifest change", async () => {
    syncAvatarToCloud();
    await settle();
    writeRaster(png("a-rewritten"));
    syncAvatarToCloud();
    await settle();

    expect(patches.map((p) => p.body.avatar_base64)).toEqual([
      png("a").toString("base64"),
      png("a-rewritten").toString("base64"),
    ]);
  });

  test("re-registering to another assistant id re-sends the same raster", async () => {
    syncAvatarToCloud();
    await settle();
    seedCloud("asst-2");
    syncAvatarToCloud();
    await settle();
    syncAvatarToCloud();
    await settle();

    expect(patches.map((p) => p.path)).toEqual([
      "/v1/assistants/asst-1/",
      "/v1/assistants/asst-2/",
    ]);
    expect(patches[1].body.avatar_base64).toBe(png("a").toString("base64"));
  });

  test("rapid changes collapse into one PATCH carrying the newest raster", async () => {
    syncAvatarToCloud();
    syncAvatarToCloud();
    writeManifest(imageState("etag-c"));
    writeRaster(png("c"));
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0].body.avatar_base64).toBe(png("c").toString("base64"));
  });

  test("removing the avatar nulls both images", async () => {
    syncAvatarToCloud();
    await settle();
    writeManifest(NONE);
    rmSync(getAvatarImagePath(), { force: true });
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(2);
    expect(patches[1].body).toEqual({
      avatar_base64: null,
      notification_avatar_base64: null,
    });
  });

  test("a 400 naming the notification avatar still clears the avatar", async () => {
    writeManifest(NONE);
    rmSync(getAvatarImagePath(), { force: true });
    respond = () =>
      patches.length === 1
        ? new Response('{"notification_avatar_base64":["Unknown field"]}', {
            status: 400,
          })
        : new Response("{}", { status: 200 });
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(2);
    expect(patches[0].body).toEqual({
      avatar_base64: null,
      notification_avatar_base64: null,
    });
    expect(patches[1].body).toEqual({ avatar_base64: null });
    // The removal key, so a later enqueue reads as already synced.
    expect(JSON.parse(readFileSync(syncStatePath, "utf-8")).key).toEndWith(
      `|${REMOVAL_KEY}`,
    );

    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(2);
  });

  test("a removal key recorded before the notification field re-sends once", async () => {
    writeManifest(NONE);
    rmSync(getAvatarImagePath(), { force: true });
    mkdirSync(dirname(syncStatePath), { recursive: true });
    writeFileSync(
      syncStatePath,
      JSON.stringify({ key: LEGACY_REMOVAL_KEY, syncedAt: Date.now() }),
    );

    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({
      avatar_base64: null,
      notification_avatar_base64: null,
    });
    expect(JSON.parse(readFileSync(syncStatePath, "utf-8")).key).toEndWith(
      `|${REMOVAL_KEY}`,
    );

    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
  });

  test("an image avatar with a missing PNG is skipped, not cleared", async () => {
    syncAvatarToCloud();
    await settle();
    rmSync(getAvatarImagePath(), { force: true });
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
  });

  test("a character whose re-render failed is skipped, not cleared", async () => {
    syncAvatarToCloud();
    await settle();
    writeManifest({ ...characterState(), source: null });
    rmSync(getAvatarImagePath(), { force: true });
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
  });

  test("a symlinked raster is never uploaded", async () => {
    const outside = join(dir, "outside.png");
    writeFileSync(outside, png("secret"));
    rmSync(getAvatarImagePath());
    symlinkSync(outside, getAvatarImagePath());
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(0);
  });

  test("a raster whose bytes are not an image is never uploaded", async () => {
    writeRaster(Buffer.from("AKIA-not-an-image-at-all"));
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(0);
  });

  test("the reader refuses a raster outside the avatar dir", () => {
    const outside = join(dir, "elsewhere.png");
    writeFileSync(outside, png("elsewhere"));
    expect(readContainedAvatarRaster(outside)).toBeNull();
  });

  test("skips oversized rasters when resvg is unavailable", async () => {
    writeRaster(OVERSIZED);
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(0);
  });

  test.skipIf(!nativeRenderer)(
    "downscales oversized rasters through resvg",
    async () => {
      enableRenderer();
      writeRaster(OVERSIZED);
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body.avatar_base64).toStartWith("iVBOR");
    },
  );

  test.skipIf(!nativeRenderer)(
    "downscales an oversized JPEG through resvg",
    async () => {
      enableRenderer();
      writeRaster(OVERSIZED_JPEG);
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body.avatar_base64).toStartWith("iVBOR");
      expect(lastResvgSvg).toContain('href="data:image/jpeg;base64,');
    },
  );

  test.skipIf(!nativeRenderer)(
    "skips an oversized WebP instead of uploading a blank render",
    async () => {
      enableRenderer();
      lastResvgSvg = "";
      writeRaster(OVERSIZED_WEBP);
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(0);
      expect(lastResvgSvg).toBe("");
    },
  );

  test.skipIf(!nativeRenderer)(
    "skips when the downscaled raster still exceeds the cap",
    async () => {
      enableRenderer();
      oversizedOutput = true;
      writeRaster(OVERSIZED);
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(0);
    },
  );

  test.skipIf(!nativeRenderer)(
    "PATCHes the notification avatar alongside the raster",
    async () => {
      enableRenderer();
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({
        avatar_base64: png("a").toString("base64"),
        notification_avatar_base64: expect.stringMatching(/^iVBOR/),
      });
      expect(lastResvgSvg).toContain("<circle");
    },
  );

  test("omits the notification avatar when resvg is unavailable", async () => {
    syncAvatarToCloud();
    await settle();

    expect(patches[0].body).toEqual({
      avatar_base64: png("a").toString("base64"),
    });
  });

  test.skipIf(!nativeRenderer)(
    "re-sends an unchanged raster once the rasterizer appears",
    async () => {
      syncAvatarToCloud();
      await settle();
      expect(patches[0].body).toEqual({
        avatar_base64: png("a").toString("base64"),
      });

      enableRenderer();
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      expect(patches[1].body).toEqual({
        avatar_base64: png("a").toString("base64"),
        notification_avatar_base64: expect.stringMatching(/^iVBOR/),
      });
    },
  );

  test.skipIf(!nativeRenderer)(
    "a changed accent re-sends an unchanged raster",
    async () => {
      enableRenderer();
      syncAvatarToCloud();
      await settle();
      writeManifest({
        ...imageState("etag-a"),
        accent: { hex: "#E9642F", source: "custom" },
      });
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      for (const patch of patches) {
        expect(patch.body.notification_avatar_base64).toStartWith("iVBOR");
      }
      expect(patches[0].body.notification_avatar_base64).not.toBe(
        patches[1].body.notification_avatar_base64,
      );
      expect(patches[1].body.avatar_base64).toBe(png("a").toString("base64"));
      expect(lastResvgSvg).toContain('fill="#FCE9E2"');
    },
  );

  test.skipIf(!nativeRenderer)(
    "a character with no stored accent wears its palette disc",
    async () => {
      enableRenderer();
      writeManifest(characterState());
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body.notification_avatar_base64).toStartWith("iVBOR");
      expect(lastResvgSvg).toContain('fill="#E6F1E7"');
    },
  );

  test.skipIf(!nativeRenderer)(
    "derives and persists an accent the manifest predates, then draws it",
    async () => {
      enableRenderer();
      writeManifest(imageState("etag-legacy"));
      writeRaster(RED_PNG);

      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body.notification_avatar_base64).toStartWith("iVBOR");
      expect(lastResvgSvg).toContain(`fill="${RED_DISC_HEX}"`);
      expect(readManifest()?.accent).toEqual({
        hex: "#c81e1e",
        source: "derived",
      });
    },
  );

  test.skipIf(!nativeRenderer)(
    "a render that failed after the key promised a disc re-uploads next sync",
    async () => {
      enableRenderer();
      renderFails = true;
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(patches[0].body).toEqual({
        avatar_base64: png("a").toString("base64"),
      });
      // The disc-less key, not the one the payload optimistically carried, so
      // the next enqueue does not read as already synced.
      expect(JSON.parse(readFileSync(syncStatePath, "utf-8")).key).toEndWith(
        ":none",
      );

      renderFails = false;
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      expect(patches[1].body).toEqual({
        avatar_base64: png("a").toString("base64"),
        notification_avatar_base64: expect.stringMatching(/^iVBOR/),
      });
    },
  );

  test.skipIf(!nativeRenderer)(
    "a 400 naming the notification avatar re-sends the raster alone",
    async () => {
      enableRenderer();
      respond = () =>
        patches.length === 1
          ? new Response(
              '{"notification_avatar_base64":["Unsupported image"]}',
              {
                status: 400,
              },
            )
          : new Response("{}", { status: 200 });
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      expect(patches[0].body.notification_avatar_base64).toStartWith("iVBOR");
      expect(patches[1].body).toEqual({
        avatar_base64: png("a").toString("base64"),
      });
      // The disc key, not the disc-less one: the cloud judged this render, so
      // a later enqueue must not redraw it and take the same 400.
      expect(JSON.parse(readFileSync(syncStatePath, "utf-8")).key).toEndWith(
        ":disc",
      );

      lastResvgSvg = "";
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      expect(lastResvgSvg).toBe("");
    },
  );

  test.skipIf(!nativeRenderer)(
    "a 400 naming something else is not re-sent without the disc",
    async () => {
      enableRenderer();
      respond = () =>
        new Response('{"avatar_base64":["Too large"]}', { status: 400 });
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(() => readFileSync(syncStatePath)).toThrow();
    },
  );

  test.skipIf(!nativeRenderer)(
    "does not render the notification avatar for a deduped payload",
    async () => {
      enableRenderer();
      syncAvatarToCloud();
      await settle();
      expect(patches).toHaveLength(1);

      lastResvgSvg = "";
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(1);
      expect(lastResvgSvg).toBe("");
    },
  );

  test("a restart with the same raster and destination does not re-upload", async () => {
    syncAvatarToCloud();
    await settle();
    expect(JSON.parse(readFileSync(syncStatePath, "utf-8"))).toEqual({
      key: expect.stringMatching(/^https:\/\/platform\.a\|asst-1\|image:/),
      syncedAt: expect.any(Number),
    });
    expect(
      existsSync(join(workspaceDir, "data", "avatar", "avatar-sync.json")),
    ).toBe(false);

    _resetSyncAvatarStateForTests();
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
  });

  test.skipIf(!nativeRenderer)(
    "an older rendering spec re-uploads the same avatar once",
    async () => {
      enableRenderer();
      syncAvatarToCloud();
      await settle();
      const current = JSON.parse(readFileSync(syncStatePath, "utf-8"));
      const previous = {
        ...current,
        key: current.key.replace(
          `:${NOTIFICATION_AVATAR_SPEC_VERSION}:`,
          `:${NOTIFICATION_AVATAR_SPEC_VERSION - 1}:`,
        ),
      };
      expect(previous.key).not.toBe(current.key);
      writeFileSync(syncStatePath, JSON.stringify(previous));

      _resetSyncAvatarStateForTests();
      syncAvatarToCloud();
      await settle();
      _resetSyncAvatarStateForTests();
      syncAvatarToCloud();
      await settle();

      expect(patches).toHaveLength(2);
      expect(patches[1].body.notification_avatar_base64).toBeDefined();
      expect(JSON.parse(readFileSync(syncStatePath, "utf-8")).key).toBe(
        current.key,
      );
    },
  );

  test("a restart re-uploads when the destination or raster changed", async () => {
    syncAvatarToCloud();
    await settle();

    _resetSyncAvatarStateForTests();
    seedCloud("asst-2");
    syncAvatarToCloud();
    await settle();

    _resetSyncAvatarStateForTests();
    writeRaster(png("a-rewritten"));
    syncAvatarToCloud();
    await settle();

    expect(patches.map((p) => p.path)).toEqual([
      "/v1/assistants/asst-1/",
      "/v1/assistants/asst-2/",
      "/v1/assistants/asst-2/",
    ]);
    expect(patches[2].body.avatar_base64).toBe(
      png("a-rewritten").toString("base64"),
    );
  });

  test("a persisted key older than the TTL re-uploads once and is refreshed", async () => {
    syncAvatarToCloud();
    await settle();
    const stale = JSON.parse(readFileSync(syncStatePath, "utf-8"));
    stale.syncedAt = Date.now() - AVATAR_SYNC_KEY_TTL_MS - 24 * 60 * 60 * 1000;
    writeFileSync(syncStatePath, JSON.stringify(stale));

    _resetSyncAvatarStateForTests();
    syncAvatarToCloud();
    await settle();
    _resetSyncAvatarStateForTests();
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(2);
    const refreshed = JSON.parse(readFileSync(syncStatePath, "utf-8"));
    expect(refreshed.key).toBe(stale.key);
    expect(refreshed.syncedAt).toBeGreaterThan(stale.syncedAt);
  });

  test("a key older than the TTL re-uploads without a restart", async () => {
    const start = Date.now();
    setSystemTime(new Date(start));
    try {
      syncAvatarToCloud();
      await settle();
      setSystemTime(new Date(start + AVATAR_SYNC_KEY_TTL_MS - 1));
      syncAvatarToCloud();
      await settle();
      expect(patches).toHaveLength(1);

      setSystemTime(new Date(start + AVATAR_SYNC_KEY_TTL_MS));
      syncAvatarToCloud();
      await settle();
      syncAvatarToCloud();
      await settle();
    } finally {
      setSystemTime();
    }

    expect(patches).toHaveLength(2);
    expect(JSON.parse(readFileSync(syncStatePath, "utf-8"))).toEqual({
      key: expect.stringMatching(/^https:\/\/platform\.a\|asst-1\|image:/),
      syncedAt: start + AVATAR_SYNC_KEY_TTL_MS,
    });
  });

  test("arms an unref'd timer that re-uploads at the TTL without a caller", async () => {
    const armed: Array<{ delay: number; fire: () => void }> = [];
    const realSetTimeout = globalThis.setTimeout;
    const handle = realSetTimeout(() => {}, 0);
    clearTimeout(handle);
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(
      new Proxy(realSetTimeout, {
        apply(
          _target,
          _receiver,
          [fn, delay, ...args]: Parameters<typeof setTimeout>,
        ) {
          if (
            delay !== undefined &&
            delay > AVATAR_SYNC_KEY_TTL_MS - 1000 &&
            delay <= AVATAR_SYNC_KEY_TTL_MS
          ) {
            armed.push({ delay, fire: () => fn(...args) });
            return handle;
          }
          return realSetTimeout(fn, delay, ...args);
        },
      }),
    );
    try {
      syncAvatarToCloud();
      await settle();
      expect(patches).toHaveLength(1);
      expect(armed).toHaveLength(1);

      setSystemTime(new Date(Date.now() + AVATAR_SYNC_KEY_TTL_MS));
      armed[0]!.fire();
      await settle();
    } finally {
      spy.mockRestore();
      setSystemTime();
    }

    expect(patches).toHaveLength(2);
    expect(armed).toHaveLength(2);
  });

  test("a corrupt persisted key re-uploads", async () => {
    mkdirSync(dirname(syncStatePath), { recursive: true });
    writeFileSync(syncStatePath, "{not json");
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(1);
  });

  test("a failed PATCH leaves the persisted key untouched", async () => {
    respond = () => new Response("nope", { status: 500 });
    syncAvatarToCloud();
    await settle();

    expect(() => readFileSync(syncStatePath)).toThrow();
  });

  test("no-op without a cloud client or assistant id", async () => {
    seedCloud(null);
    syncAvatarToCloud();
    await settle();
    seedCloud("");
    syncAvatarToCloud();
    await settle();

    expect(patches).toHaveLength(0);
  });
});
