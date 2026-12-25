import { afterEach, beforeEach } from "bun:test";

import {
  browserManager,
  setLaunchFn,
} from "../../tools/browser/browser-manager.js";
import type { PlaywrightCdpSession } from "../../tools/browser/playwright-cdp.js";
export function createMockPage(closed = false) {
  let _closed = closed;
  return {
    close: async () => {
      _closed = true;
    },
    isClosed: () => _closed,
    goto: async () => ({ status: () => 200, url: () => "about:blank" }),
    title: async () => "",
    url: () => "about:blank",
    evaluate: async () => null,
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    selectOption: async () => [],
    hover: async () => {},
    waitForSelector: async () => null,
    waitForFunction: async () => null,
    route: async () => {},
    unroute: async () => {},
    screenshot: async () => Buffer.from(""),
    keyboard: { press: async () => {} },
    mouse: {
      click: async () => {},
      move: async () => {},
      wheel: async () => {},
    },
    bringToFront: async () => {},
    on: () => {},
  };
}

// The browser manager opens its own window-positioning session first.
export function usePlaywrightLaunch(
  newSession: () => PlaywrightCdpSession,
  onPage?: () => void,
) {
  beforeEach(() => {
    setLaunchFn(async () => {
      let windowSession = true;
      return {
        newPage: async () => {
          onPage?.();
          return {
            ...createMockPage(),
            context: () => ({
              newCDPSession: async () => {
                if (windowSession) {
                  windowSession = false;
                  return {
                    send: async () => ({ windowId: 1 }),
                    detach: async () => {},
                  };
                }
                return newSession();
              },
            }),
          };
        },
        close: async () => {},
      };
    });
  });
  afterEach(async () => {
    setLaunchFn(null);
    await browserManager.closeAllPages();
  });
}
