/**
 * `OlderHistoryState` — the top-of-transcript row that makes scroll-up
 * pagination legible: an older page is loading, its fetch failed (retry),
 * or the conversation's history is exhausted.
 *
 * `@/i18n` is mocked to a key-returning `t`: the states and transitions
 * are under test here, not the copy — the locale catalogs cover that.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";

const actualI18n = await import("@/i18n");
mock.module("@/i18n", () => ({
  // Preserve the module's other exports — sibling suites co-running in the
  // same process import them (fixedT, Trans, …).
  ...actualI18n,
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Imported after the i18n mock so the component binds to it.
const { OlderHistoryState } = await import(
  "@/domains/chat/transcript/older-history-state"
);

const baseProps = {
  isLoadingOlder: false,
  loadOlderFailed: false,
  hasMore: true,
  onRetry: () => {},
};

afterEach(() => {
  cleanup();
});

describe("OlderHistoryState", () => {
  test("while an older page loads, renders the loading row only", () => {
    const { getByTestId, queryByTestId } = render(
      <OlderHistoryState {...baseProps} isLoadingOlder />,
    );
    expect(getByTestId("older-history-loading")).toBeDefined();
    expect(queryByTestId("older-history-failed")).toBeNull();
    expect(queryByTestId("older-history-exhausted")).toBeNull();
  });

  test("after a failed fetch, renders retry and re-issues the fetch on click", () => {
    let retries = 0;
    const { getByTestId, queryByTestId } = render(
      <OlderHistoryState
        {...baseProps}
        loadOlderFailed
        onRetry={() => {
          retries++;
        }}
      />,
    );
    expect(getByTestId("older-history-failed")).toBeDefined();
    expect(queryByTestId("older-history-exhausted")).toBeNull();
    fireEvent.click(getByTestId("older-history-retry"));
    expect(retries).toBe(1);
  });

  test("when no older pages remain, renders the beginning marker", () => {
    const { getByTestId, queryByTestId } = render(
      <OlderHistoryState {...baseProps} hasMore={false} />,
    );
    expect(getByTestId("older-history-exhausted")).toBeDefined();
    expect(queryByTestId("older-history-loading")).toBeNull();
    expect(queryByTestId("older-history-failed")).toBeNull();
  });

  test("mid-history idle (more pages exist, nothing in flight) renders nothing", () => {
    const { container } = render(<OlderHistoryState {...baseProps} />);
    expect(container.querySelector("[data-testid^='older-history']")).toBeNull();
  });

  test("a retry in flight wins over the stale failure flag", () => {
    const { getByTestId, queryByTestId } = render(
      <OlderHistoryState {...baseProps} isLoadingOlder loadOlderFailed />,
    );
    expect(getByTestId("older-history-loading")).toBeDefined();
    expect(queryByTestId("older-history-retry")).toBeNull();
  });
});
