import { afterEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { LOCAL_VOICE_CONNECT } from "@mycadet/ipc-contract";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { electronMock, recordedIpcOnListeners } from "../test-setup";

let isPackaged = false;
let appPath = process.cwd();

const protocolHandle = mock(() => undefined);
const cookieSet = mock(async () => undefined);
const cookieGet = mock(async (_filter: { url: string }) => []);
const netFetch = mock(async (url: string) => {
  const file = decodeURIComponent(new URL(url).pathname);
  const body = await fs.readFile(file, "utf8");
  return new Response(body, {
    headers: { "Content-Type": "text/html", "Content-Length": "999" },
  });
});

mock.module("electron", () =>
  electronMock({
    app: {
      get isPackaged() {
        return isPackaged;
      },
      getAppPath: () => appPath,
    },
    net: { fetch: netFetch },
    protocol: { handle: protocolHandle },
    session: {
      defaultSession: { cookies: { set: cookieSet, get: cookieGet } },
    },
  }),
);

import * as realLocalMode from "@mycadet/local-mode";

const forwardOperator = mock(async (): Promise<Response | null> => null);

mock.module("@mycadet/local-mode", () => ({
  ...realLocalMode,
  forwardOperatorRequest: forwardOperator,
}));
mock.module("./about", () => ({
  getVersionInfo: () => ({ version: "9.9.9" }),
}));
mock.module("./app-logger", () => ({
  default: { error: mock(), warning: mock(), info: mock(), warn: mock() },
}));
let servedConfig: { assistantId?: string; assistantName?: string } = {
  assistantName: "A<ria",
};
let runtimeWebDist: string | undefined;
let voicePort: number | undefined;
let cliInstallDir: string;

mock.module("@mycadet/local-mode", () => ({
  readLockfile: () => ({ assistants: [] }),
  servedConfigFromLockfile: () => servedConfig,
  servedAssistantFromLockfile: () =>
    voicePort
      ? { assistantId: "voice-test", cloud: "local", port: voicePort }
      : runtimeWebDist
        ? { cloud: "local" }
        : undefined,
  localRuntimeWebDist: () => runtimeWebDist,
}));
mock.module("./cli-installer", () => ({
  getCliInstallDir: () => cliInstallDir,
  ensureCliInstalled: async () => {},
}));

const { registerAppProtocol } = await import("./app-protocol-forward");

// Captured before any test redefines it, so the packaged test's win32
// platform mock restores the real one afterwards.
const ORIGINAL_PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(
  process,
  "platform",
) ?? {
  value: process.platform,
};

// The dev layout the handler derives on its own: `appPath` sits two
// levels under the fake repo root, so `clients/web/dist` is the web
// bundle and `clients/app/dist/standalone` the app shell.
let fakeRepo = "";
let handler: ((r: Request) => Promise<Response>) | undefined;

const register = async (): Promise<void> => {
  registerAppProtocol("macos");
  const [, h] = protocolHandle.mock.calls.at(-1) as unknown as [
    string,
    (r: Request) => Promise<Response>,
  ];
  handler = h;
};

const writeRenderer = async (root: string, body: string): Promise<void> => {
  await fs.writeFile(
    path.join(root, "index.html"),
    `<html><head></head><body>${body}</body></html>`,
  );
};

afterEach(async () => {
  servedConfig = { assistantName: "A<ria" };
  forwardOperator.mockClear();
  forwardOperator.mockResolvedValue(null);
  cookieSet.mockClear();
  isPackaged = false;
  runtimeWebDist = undefined;
  delete (process as unknown as { resourcesPath?: string }).resourcesPath;
  Object.defineProperty(process, "platform", ORIGINAL_PLATFORM_DESCRIPTOR);
});

const setupDev = async (): Promise<void> => {
  fakeRepo = await fs.mkdtemp(path.join(os.tmpdir(), "apf-repo-"));
  const webRoot = path.join(fakeRepo, "clients", "web", "dist");
  const appRoot = path.join(fakeRepo, "clients", "app", "dist", "standalone");
  await fs.mkdir(path.join(webRoot, "assets"), { recursive: true });
  await fs.mkdir(appRoot, { recursive: true });
  await writeRenderer(webRoot, "web");
  await fs.writeFile(
    path.join(webRoot, "assets", "index.js"),
    "console.log(1)",
  );
  await writeRenderer(appRoot, "shell");
  appPath = path.join(fakeRepo, "clients", "electron");
};

const setupPackaged = async (): Promise<void> => {
  const resources = await fs.mkdtemp(path.join(os.tmpdir(), "apf-res-"));
  const webRoot = path.join(resources, "cli-runtime", "web-dist");
  const appRoot = path.join(resources, "app-dist");
  await fs.mkdir(webRoot, { recursive: true });
  await fs.mkdir(appRoot, { recursive: true });
  await writeRenderer(webRoot, "web");
  await writeRenderer(appRoot, "shell");
  (process as unknown as { resourcesPath: string }).resourcesPath = resources;
  isPackaged = true;
  Object.defineProperty(process, "platform", { value: "win32" });
};

describe("registerAppProtocol", () => {
  test("the relative desktop voice route relays audio through the selected gateway", async () => {
    let upstreamPath = "";
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        upstreamPath = new URL(request.url).pathname;
        return server.upgrade(request)
          ? undefined
          : new Response(null, { status: 400 });
      },
      websocket: {
        message(socket, message) {
          socket.send(message);
        },
      },
    });
    voicePort = gateway.port;
    const { authorityCookieJar } = await import("./authority-cookie-jar");
    await authorityCookieJar.set(`http://127.0.0.1:${voicePort}`, {
      name: "cadet_web_access",
      value: "voice-token",
    });
    const { installLocalVoice } = await import("./local-voice");
    installLocalVoice();
    const listener = recordedIpcOnListeners.get(LOCAL_VOICE_CONNECT)?.at(-1);
    if (!listener) throw new Error("Missing voice IPC listener");
    const events = new EventEmitter();
    const port = Object.assign(events, {
      start() {},
      close() {
        events.emit("close");
      },
      postMessage(message: unknown) {
        events.emit("output", message);
      },
    });
    try {
      const response = new Promise<unknown>((resolve) => {
        port.on("output", (event) => {
          if (event.type === "open") {
            port.emit("message", { data: new Uint8Array([1, 2]).buffer });
          } else {
            resolve(event);
          }
        });
      });
      listener(
        { senderFrame: { origin: "app://mycadet.ai" }, ports: [port] },
        "/v1/assistants/voice-test/live-voice",
      );
      expect(await response).toEqual({
        type: "message",
        data: new Uint8Array([1, 2]).buffer,
      });
      expect(upstreamPath).toBe("/v1/assistants/voice-test/live-voice");
    } finally {
      port.close();
      gateway.stop(true);
      voicePort = undefined;
    }
  });

  test("the operator pass carries the session jar", async () => {
    await setupDev();
    await register();
    forwardOperator.mockResolvedValueOnce(new Response("retired"));
    const request = new Request("app://mycadet.ai/v1/assistants/a/retire/", {
      method: "DELETE",
    });
    const response = await handler!(request);
    expect(await response.text()).toBe("retired");
    // The cloud surfaces (`/_allauth`, `/accounts`, the `/v1` user paths)
    // ride the forward's own arm row — tested in local-mode. Here the
    // contract is the OPTIONS: the session jar is the rows' cookie source
    // and sink; the dialing itself is local-mode's (the ambient fetch).
    expect(forwardOperator).toHaveBeenCalledWith(
      request,
      expect.objectContaining({
        cookieJar: expect.anything(),
      }),
    );
  });

  test("an operator pass hands back to the renderer assets", async () => {
    await setupDev();
    await register();
    // The real forward's arm answers cloud paths; the mocked pass here
    // returns null for everything, so this pins the ORDER — the pass is
    // the only API surface, and what it passes reaches the asset chain's
    // SPA fallback, not an API error.
    const response = await handler!(
      new Request("app://mycadet.ai/v1/assistants/a/conversations"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<body>shell</body>");
  });

  test("unmatched requests 404", async () => {
    await setupDev();
    await register();
    const response = await handler!(
      new Request("app://mycadet.ai/assets/missing.js"),
    );
    expect(response.status).toBe(404);
  });

  test("a foreign host is forbidden before any forward", async () => {
    await setupDev();
    await register();
    const response = await handler!(
      new Request("app://evil.com/v1/assistants/a/conversations"),
    );
    expect(response.status).toBe(403);
    expect(forwardOperator).not.toHaveBeenCalled();
  });

  test("config endpoints are gone — no host serves the config json", async () => {
    await setupDev();
    await register();
    // The base URL is the window's own origin and the device id is the
    // client's own, so the config endpoint has no cargo left: nuked on
    // every host. A stray hit rides the pass (the mocked forward passes,
    // the asset chain's SPA fallback answers) — never the config json.
    forwardOperator.mockResolvedValueOnce(null);
    const response = await handler!(
      new Request("app://mycadet.ai/assistant/__config"),
    );
    expect(response.headers.get("content-type")).not.toBe("application/json");
  });

  test("the injected identity stays current after hatch and assistant switching", async () => {
    await setupDev();
    servedConfig = {};
    await register();
    for (const assistantId of ["hatched", "switched"]) {
      servedConfig = { assistantId, assistantName: assistantId };
      const document = await handler!(
        new Request("app://mycadet.ai/web/assistant/conversations/new"),
      );
      expect(await document.text()).toContain(`"assistantId":"${assistantId}"`);
    }
  });

  test("app-shell index html gets the config injected", async () => {
    await setupDev();
    await register();
    const response = await handler!(new Request("app://mycadet.ai/some/route"));
    const body = await response.text();
    expect(body).toContain("<body>shell</body>");
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response.headers.get("content-length")).toBeNull();
  });

  test("the web-mount index html gets the config injected too", async () => {
    await setupDev();
    await register();
    const response = await handler!(
      new Request("app://mycadet.ai/web/assistant/index.html"),
    );
    const body = await response.text();
    expect(body).toContain("<body>web</body>");
  });

  test("the app shell owns /assistant documents — onboarding refreshes stay app-side", async () => {
    await setupDev();
    await register();
    const shell = await handler!(
      new Request(
        "app://mycadet.ai/assistant/onboarding/research?hosting=local",
      ),
    );
    expect(await shell.text()).toContain("<body>shell</body>");
    const root = await handler!(new Request("app://mycadet.ai/assistant"));
    expect(await root.text()).toContain("<body>shell</body>");
  });

  test("web-mount assets ride the web root verbatim", async () => {
    await setupDev();
    await register();
    // The iframe's asset URLs: the `/web` mount for frame-relative
    // requests and the vite `base` prefix (`/assistant/assets/*`) for the
    // hashed assets the document references.
    const viaBase = await handler!(
      new Request("app://mycadet.ai/assistant/assets/index.js"),
    );
    expect(await viaBase.text()).toBe("console.log(1)");
    const viaFrame = await handler!(
      new Request("app://mycadet.ai/web/assistant/assets/index.js"),
    );
    expect(await viaFrame.text()).toBe("console.log(1)");
  });

  test("packaged windows reads the web bundle inside the cli runtime", async () => {
    await setupPackaged();
    await register();
    const web = await handler!(
      new Request("app://mycadet.ai/web/assistant/index.html"),
    );
    expect(await web.text()).toContain("<body>web</body>");
    const shell = await handler!(new Request("app://mycadet.ai/some/route"));
    expect(await shell.text()).toContain("<body>shell</body>");
  });

  test("packaged Mac uses the selected local runtime for the frame and its assets", async () => {
    await setupPackaged();
    Object.defineProperty(process, "platform", { value: "darwin" });
    runtimeWebDist = path.join(process.resourcesPath, "runtime-web");
    await fs.mkdir(path.join(runtimeWebDist, "assets"), { recursive: true });
    await writeRenderer(runtimeWebDist, "runtime web");
    await fs.writeFile(
      path.join(runtimeWebDist, "assets", "bundle.js"),
      "runtime asset",
    );
    await register();

    const frame = await handler!(new Request("app://mycadet.ai/web/assistant"));
    expect(await frame.text()).toContain("<body>runtime web</body>");
    const asset = await handler!(
      new Request("app://mycadet.ai/assistant/assets/bundle.js"),
    );
    expect(await asset.text()).toBe("runtime asset");
    const about = await handler!(new Request("app://mycadet.ai/about"));
    expect(await about.text()).toContain("<body>shell</body>");
  });

  test("packaged Mac serves the CLI's web package when there is no instance web bundle", async () => {
    await setupPackaged();
    Object.defineProperty(process, "platform", { value: "darwin" });
    await fs.rm(path.join(process.resourcesPath, "cli-runtime"), {
      recursive: true,
    });
    cliInstallDir = path.join(process.resourcesPath, "cli");
    const dist = path.join(
      cliInstallDir,
      "node_modules",
      "@mycadet",
      "web",
      "dist",
    );
    await register();
    const url = "app://mycadet.ai/web/assistant";
    expect((await handler!(new Request(url))).status).toBe(503);

    await fs.mkdir(dist, { recursive: true });
    await writeRenderer(dist, "CLI web");
    const frame = await handler!(new Request(url));
    expect(await frame.text()).toContain("<body>CLI web</body>");
  });

  test("the operator forward carries the session jar as its cookie source and sink", async () => {
    await setupDev();
    await register();
    forwardOperator.mockResolvedValueOnce(new Response("ok"));
    await handler!(new Request("app://mycadet.ai/v1/conversations"));
    const [, options] = (forwardOperator.mock.calls.at(-1) ??
      []) as unknown as [
      Request,
      {
        cookieJar: {
          get: (url: string) => Promise<unknown[]>;
          set: (url: string, cookie: unknown) => Promise<void>;
        };
      },
    ];
    expect(typeof options.cookieJar.get).toBe("function");
    expect(typeof options.cookieJar.set).toBe("function");
    await options.cookieJar.set("http://127.0.0.1:7830", {
      name: "cadet_web_access",
      value: "edge-token-1",
    });
    expect(await options.cookieJar.get("http://127.0.0.1:7830")).toEqual([
      { name: "cadet_web_access", value: "edge-token-1" },
    ]);
    expect(await options.cookieJar.get("http://127.0.0.1:7831")).toEqual([]);
  });

  test("the jar adapter writes through to the cookie store, best-effort", async () => {
    await setupDev();
    await register();
    forwardOperator.mockResolvedValueOnce(new Response("ok"));
    await handler!(new Request("app://mycadet.ai/v1/conversations"));
    const [, options] = (forwardOperator.mock.calls.at(-1) ??
      []) as unknown as [
      Request,
      { cookieJar: { set: (url: string, cookie: unknown) => Promise<void> } },
    ];
    await options.cookieJar.set("http://127.0.0.1:7833", {
      name: "cadet_web_access",
      value: "edge-token-1",
      httpOnly: true,
      path: "/",
      sameSite: "strict",
    });
    // The new adapter never writes credentials into Chromium's shared host jar.
    expect(cookieSet).not.toHaveBeenCalled();
    await expect(
      options.cookieJar.set("app://mycadet.ai", { name: "x", value: "y" }),
    ).resolves.toBeUndefined();
  });
});
