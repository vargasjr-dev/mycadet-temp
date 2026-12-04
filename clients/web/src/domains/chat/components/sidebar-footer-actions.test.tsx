/**
 * Tests for `SidebarFooterActions`.
 *
 * The footer's two actions are direct controls (no popover), so every
 * presentation renders its controls into the static tree and the interactive
 * assertions run against the DOM renderer.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";

import { SideMenu } from "@mycadet/design-library";

import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import {
  restoreStubbedModules,
  stubModule,
} from "@/utils/module-mock.test-helper";
import { routes } from "@/utils/routes";

// The stubs below register their undo with `restoreStubbedModules` —
// `mock.module` is process-global in bun, so a replacement left standing
// outlives this file.
afterAll(restoreStubbedModules);

// Capture navigate() targets so the destinations can be asserted without a
// live Router.
let navigateArgs: unknown[] = [];
stubModule("react-router", await import("react-router"), {
  useNavigate: () => (to: unknown) => {
    navigateArgs.push(to);
  },
});

// Records the paths the footer warms. Which chunks a path pulls in is
// `prefetch-route.test.ts`'s business; this suite owns only when the footer
// asks.
const prefetchedPaths: string[] = [];
stubModule("@/lib/prefetch-route", await import("@/lib/prefetch-route"), {
  prefetchRoute: (href?: string) => {
    prefetchedPaths.push(href ?? "");
  },
});

// The dialog lives in the app shell; the footer only asks for it. The seam's
// own postMessage shape is `request-share-feedback.test.ts`'s business.
const shareFeedbackCalls: number[] = [];
stubModule(
  "@/lib/auth/request-share-feedback",
  await import("@/lib/auth/request-share-feedback"),
  {
    requestShareFeedback: () => {
      shareFeedbackCalls.push(1);
    },
  },
);

const { SidebarFooterActions } =
  await import("@/domains/chat/components/sidebar-footer-actions");

/** Text a sighted user would read, with every tag and attribute stripped. */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, "").trim();
}

function railMarkup(collapsed: boolean): string {
  return renderToStaticMarkup(
    <SideMenu ariaLabel="Assistant navigation" variant="rail" collapsed={collapsed}>
      <SideMenu.Footer>
        <SidebarFooterActions />
      </SideMenu.Footer>
    </SideMenu>,
  );
}

/**
 * Makes the page look framed (the app shell's iframe) for the duration of
 * `body`, the way the real embedding does — `window.parent !== window`.
 */
async function framed<T>(body: () => Promise<T> | T): Promise<T> {
  const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
  const messages: unknown[][] = [];
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: { postMessage: (...args: unknown[]) => messages.push(args) },
  });
  try {
    return await body();
  } finally {
    if (originalParent) {
      Object.defineProperty(window, "parent", originalParent);
    } else {
      Reflect.deleteProperty(window, "parent");
    }
  }
}

beforeEach(() => {
  navigateArgs = [];
  shareFeedbackCalls.length = 0;
  useAssistantIdentityStore.getState().clearIdentity();
  useResolvedAssistantStore.getState().resetAssistant();
  prefetchedPaths.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("SidebarFooterActions", () => {
  test("expanded rail: a labeled Settings pill beside the feedback icon", async () => {
    await framed(async () => {
      const html = railMarkup(false);

      // Settings is visible text on the pill; feedback is icon-only but named.
      expect(visibleText(html)).toContain("Settings");
      expect(html).toContain('aria-label="Share Feedback"');
      // The old Preferences surface is gone everywhere.
      expect(html).not.toContain("Preferences");
      // No menu indirection: nothing announces a popup it opens.
      expect(html).not.toContain('aria-haspopup="dialog"');
    });
  });

  test("collapsed rail: two tiles, no visible labels, both named", async () => {
    await framed(async () => {
      const html = railMarkup(true);

      // Fixed squares with the glyphs centered — no capsule to clip mid-word.
      expect(html).toContain("size-[var(--side-menu-tile-size)]");
      expect(visibleText(html)).toBe("");
      expect(html).toContain('aria-label="Settings"');
      expect(html).toContain('aria-label="Share Feedback"');
    });
  });

  test("unframed, the feedback control drops out — the shell owns the dialog", () => {
    // SSR and the standalone browser share the unframed shape: no `window`,
    // or `window.parent === window`, leave only Settings behind.
    const html = railMarkup(false);
    expect(visibleText(html)).toContain("Settings");
    expect(html).not.toContain("Share Feedback");
  });

  test("overlay presentation: Settings pill beside the feedback icon", async () => {
    await framed(async () => {
      const html = renderToStaticMarkup(
        <SidebarFooterActions presentation="overlay" />,
      );

      expect(visibleText(html)).toContain("Settings");
      expect(html).toContain('aria-label="Share Feedback"');
      expect(html).not.toContain("Preferences");
    });
  });

  test("mounting warms the Settings route, once", async () => {
    render(<SidebarFooterActions />);

    expect(prefetchedPaths).toEqual([routes.settings.root]);

    // Unmount/remount is a fresh mount (chunks are module-cached, the ref is
    // per-instance) — a second warm is the component being honest about its
    // own lifetime, not a leak.
    cleanup();
    render(<SidebarFooterActions />);
    expect(prefetchedPaths).toEqual([
      routes.settings.root,
      routes.settings.root,
    ]);
  });

  test("the Settings pill navigates to the settings root", async () => {
    render(<SidebarFooterActions />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      await Promise.resolve();
    });

    expect(navigateArgs).toEqual([routes.settings.root]);
  });

  test("the feedback icon asks the app frame to open the dialog", async () => {
    await framed(async () => {
      render(<SidebarFooterActions />);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Share Feedback" }));
        await Promise.resolve();
      });

      // The ask IS the feature here: the shell listens for it and shows the
      // dialog over the frame. No local dialog is mounted.
      expect(shareFeedbackCalls).toEqual([1]);
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  // Billing management moved to the cloud's account pages and usage reading
  // to the settings usage page; the footer names neither.
  test("the footer carries no billing or usage entries", () => {
    const html = railMarkup(false);
    expect(html).not.toMatch(/usage/i);
    expect(html).not.toMatch(/credits/i);
  });
});
