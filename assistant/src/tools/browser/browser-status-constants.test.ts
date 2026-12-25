import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useDevTools } from "../../__tests__/helpers/devtools.js";
import { usePlaywrightLaunch } from "../../__tests__/helpers/playwright.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { HostBrowserProxy } from "../../daemon/host-browser-proxy.js";
import { CHROME_EXTENSION_INSTALL_HINT } from "../capability-offer.js";
import { DESKTOP_APP_INSTALL_HINT } from "../capability-offer.js";
import type { ToolContext } from "../types.js";
import {
  BROWSER_STATUS_INPUT_FIELD,
  BROWSER_STATUS_MODE,
} from "./browser-status-constants.js";
import { CdpError } from "./cdp-client/errors.js";
let failure: CdpError | null = null;
useDevTools(() => ({ result: { result: { value: "complete" } } }));
usePlaywrightLaunch(() => ({
  on: () => {},
  send: async () => ({ result: { value: "complete" } }),
  detach: async () => {},
}));
afterEach(() => HostBrowserProxy.disposeInstance());
function connectBrowser(extension = true) {
  const proxy = HostBrowserProxy.instance;
  proxy.request = async () => {
    if (failure?.code === "transport_error") {
      throw failure;
    }
    return {
      isError: !!failure,
      content: JSON.stringify(
        failure
          ? { message: failure.message }
          : { result: { value: "complete" } },
      ),
    };
  };
  proxy.isAvailable = () => true;
  proxy.hasExtensionClient = () => extension;
}
const { executeBrowserStatus } = await import("./browser-execution.js");

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "test-conversation",
    trustClass: "guardian",
    ...overrides,
  };
}

describe("executeBrowserStatus", () => {
  beforeEach(() => {
    // Seed the cdp-inspect backend enabled for real; the status path reads
    // `hostBrowser.cdpInspect.enabled` when reporting mode diagnostics.
    setConfig("hostBrowser", { cdpInspect: { enabled: true } });
    failure = null;
  });

  test("reports extension preflight-unavailable when no host browser proxy is bound", async () => {
    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(false);
    expect(extension.verified).toBe("preflight");
  });

  test("supports mode filtering via browser_mode", async () => {
    const result = await executeBrowserStatus(
      { browser_mode: BROWSER_STATUS_MODE.LOCAL },
      makeContext(),
    );
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    expect(payload.checkedModes).toEqual([BROWSER_STATUS_MODE.LOCAL]);
    expect(payload.modes).toHaveLength(1);
    expect(payload.modes[0].mode).toBe(BROWSER_STATUS_MODE.LOCAL);
  });

  test("validates check_local_launch type", async () => {
    const result = await executeBrowserStatus(
      { [BROWSER_STATUS_INPUT_FIELD.CHECK_LOCAL_LAUNCH]: "yes" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      `${BROWSER_STATUS_INPUT_FIELD.CHECK_LOCAL_LAUNCH} must be a boolean`,
    );
  });

  test("reports extension as connected when probe fails on restricted chrome:// page", async () => {
    connectBrowser();
    failure = new CdpError("cdp_error", "Cannot access a chrome:// URL");

    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(true);
    expect(extension.verified).toBe("active_probe");
    expect(extension.details.restrictedActiveTab).toBe(true);
  });

  // ── macOS host-browser proxy mode tests ─────────────────────────────

  test("reports extension as available when singleton proxy is connected", async () => {
    connectBrowser();
    const result = await executeBrowserStatus(
      {},
      makeContext({
        transportInterface: "macos",
      }),
    );
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(true);
    expect(extension.verified).toBe("active_probe");
    expect(extension.details.transport).toBe("extension-ws");
  });

  test("reports extension unavailable when no Chrome Extension is connected", async () => {
    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(false);
    expect(extension.summary).toContain("no Chrome Extension is connected");
    expect(extension.verified).toBe("preflight");
    expect(extension.details.transport).toBe("extension-ws");
    expect(extension.userActions).toEqual([
      CHROME_EXTENSION_INSTALL_HINT,
      DESKTOP_APP_INSTALL_HINT,
      "Tell the user to make sure a browser is open with the Cadet Chrome extension on.",
    ]);
  });

  test("probe failure diagnostics include remediation actions", async () => {
    connectBrowser();
    failure = new CdpError(
      "transport_error",
      "transport disconnected before response",
    );

    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(false);
    expect(extension.summary).toContain("probe failed");
    expect(extension.userActions).toEqual([
      CHROME_EXTENSION_INSTALL_HINT,
      DESKTOP_APP_INSTALL_HINT,
      "Tell the user to make sure a browser is open with the Cadet Chrome extension on.",
    ]);
  });

  test("recommendation order follows auto candidate precedence with available extension", async () => {
    connectBrowser();
    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    // Extension is the top auto candidate and is available, so it should be recommended
    expect(payload.recommendedMode).toBe(BROWSER_STATUS_MODE.EXTENSION);
    expect(payload.autoCandidateOrder[0]).toBe(BROWSER_STATUS_MODE.EXTENSION);
  });

  test("recommendation falls to cdp-inspect when extension is unavailable", async () => {
    // No singleton proxy → extension unavailable
    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    // Extension is unavailable, so recommendation should fall to next available
    expect(payload.recommendedMode).toBe(BROWSER_STATUS_MODE.CDP_INSPECT);
  });

  test("host-bridge auto candidate is reported but never recommended as a status mode", async () => {
    // Bridge-only scenario: the auto candidate list leads with host-bridge,
    // which is not a pinnable status mode — recommendation must fall to the
    // first candidate that IS a checkable mode.
    connectBrowser(false);

    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    expect(payload.autoCandidateOrder[0]).toBe("host-bridge");
    expect(payload.recommendedMode).toBe(BROWSER_STATUS_MODE.CDP_INSPECT);
  });

  test("restricted chrome:// page probe includes transport details", async () => {
    connectBrowser();
    failure = new CdpError("cdp_error", "Cannot access a chrome:// URL");

    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(true);
    expect(extension.details.transport).toBe("extension-ws");
  });

  test("reports extension as connected when probe fails on the Chrome Web Store / extensions gallery", async () => {
    connectBrowser();
    failure = new CdpError(
      "cdp_error",
      "The extensions gallery cannot be scripted.",
    );

    const result = await executeBrowserStatus({}, makeContext());
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content);
    const extension = payload.modes.find(
      (m: { mode: string }) => m.mode === BROWSER_STATUS_MODE.EXTENSION,
    );
    expect(extension).toBeDefined();
    expect(extension.available).toBe(true);
    expect(extension.verified).toBe("active_probe");
    expect(extension.details.restrictedActiveTab).toBe(true);
  });
});
