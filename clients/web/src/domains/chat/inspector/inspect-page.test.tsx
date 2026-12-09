/**
 * Tests for the timeline inspector route. bun:test runs without a DOM, so
 * the page renders via `renderToStaticMarkup` with the data hooks mocked;
 * the timeline model itself is covered in timeline-model.test.ts.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";

// ---------------------------------------------------------------------------
// Mutable per-test stubs
// ---------------------------------------------------------------------------

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error != null &&
    "code" in error &&
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- narrowing an unknown error envelope
    (error as Record<string, unknown>).code === code
  );
}

let paramsStub: { conversationId?: string } = {};
let searchParamsMap = new Map<string, string>();

let assistantStub: { assistantId: string | undefined } = {
  assistantId: "asst-1",
};

let contextStub: {
  data:
    | {
        messageId?: string | null;
        conversationId: string | null;
        conversationKey: string | null;
        conversationKind: string;
        conversationTotalEstimatedCostUsd: number | null;
        logs: Array<Record<string, unknown>>;
        memoryRecall: null;
        memoryV2Activation: null;
      }
    | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => void;
} = {
  data: undefined,
  isLoading: true,
  isError: false,
  error: null,
  refetch: () => {},
};

let messageListStub: Array<Record<string, unknown>> = [];

let activeConversationStub: { title: string | null } | undefined = {
  title: "deploy-fail retries",
};

// ---------------------------------------------------------------------------
// Module mocks — only the modules this test owns.
// ---------------------------------------------------------------------------

mock.module("react-router", () => ({
  useParams: () => paramsStub,
  useSearchParams: () => [
    new URLSearchParams(Object.fromEntries(searchParamsMap)),
    () => {},
  ],
  useNavigate: () => () => {},
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => assistantStub.assistantId,
}));

mock.module("@/domains/chat/inspector/inspector-api", () => ({
  isLlmRequestLogsDisabledError: (error: unknown) =>
    hasCode(error, "LLM_REQUEST_LOGS_DISABLED"),
  useLlmContext: () => contextStub,
  useConversationMessageList: () => ({
    data: messageListStub,
    isLoading: false,
    isError: false,
  }),
}));

mock.module("@/domains/chat/hooks/use-active-conversation", () => ({
  useActiveConversation: () => activeConversationStub,
}));

// The summary-view module stays REAL: its flag reads the client feature
// flag store mocked above. Mocking it here would force `view=summary`
// into sibling suites' real inspector-api expectations (mock.module is
// process-wide). The detail/payload query modules also stay real — the
// call detail pane never renders in these tests (no `?callId=`).

mock.module("@/runtime/is-electron", () => ({
  isElectron: () => false,
}));

// ---------------------------------------------------------------------------
// Subject (imported AFTER mocks)
// ---------------------------------------------------------------------------

import { InspectPage } from "@/domains/chat/inspector/inspect-page";

function renderInspector(): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <InspectPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  paramsStub = { conversationId: "conv-default" };
  searchParamsMap = new Map();
  assistantStub = { assistantId: "asst-1" };
  contextStub = {
    data: undefined,
    isLoading: true,
    isError: false,
    error: null,
    refetch: () => {},
  };
  messageListStub = [];
  activeConversationStub = { title: "deploy-fail retries" };
});

describe("InspectPage", () => {
  test("renders the loading state", () => {
    const html = renderInspector();
    expect(html).toContain("Loading");
  });

  test("renders the logging-disabled state with the enable toggle", () => {
    contextStub = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { code: "LLM_REQUEST_LOGS_DISABLED" },
      refetch: () => {},
    };
    const html = renderInspector();
    expect(html).toContain("LLM request logging is off");
  });

  test("renders the generic error state with retry", () => {
    contextStub = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error("boom"),
      refetch: () => {},
    };
    const html = renderInspector();
    expect(html).toContain("Failed to load");
    expect(html).toContain("Retry");
  });

  test("renders the empty state when no logs exist", () => {
    contextStub = {
      data: {
        conversationId: "conv-default",
        conversationKey: null,
        messageId: null,
        conversationKind: "standard",
        conversationTotalEstimatedCostUsd: null,
        logs: [],
        memoryRecall: null,
        memoryV2Activation: null,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => {},
    };
    const html = renderInspector();
    expect(html).toContain("No LLM calls recorded for this conversation.");
  });

  test("renders the timeline with turn cards, rows, and the top-bar stats", () => {
    const t0 = Date.parse("2026-12-08T14:00:00Z");
    const t1 = t0 + 1_000;
    contextStub = {
      data: {
        conversationId: "conv-default",
        conversationKey: null,
        messageId: null,
        conversationKind: "standard",
        conversationTotalEstimatedCostUsd: 0.0049,
        logs: [
          {
            id: "log-1",
            createdAt: t1,
            requestPayload: null,
            responsePayload: null,
            summary: {
              model: "glm-5p3-flash",
              estimatedCostUsd: 0.0031,
              durationMs: 612,
              responseToolCallCount: 1,
            },
          },
          {
            id: "log-2",
            createdAt: t1 + 100,
            requestPayload: null,
            responsePayload: null,
            summary: {
              model: "glm-5p3-flash",
              estimatedCostUsd: 0.0018,
              durationMs: 480,
            },
          },
        ],
        memoryRecall: null,
        memoryV2Activation: null,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => {},
    };
    messageListStub = [
      {
        id: "u1",
        role: "user",
        timestamp: new Date(t0).toISOString(),
        contentBlocks: [{ type: "text", text: "why did my deploy fail?" }],
      },
      {
        id: "a1",
        role: "assistant",
        timestamp: new Date(t1).toISOString(),
        contentBlocks: [
          {
            type: "tool_use",
            toolCall: {
              name: "shell.run",
              startedAt: t1 + 612,
              completedAt: t1 + 624,
              isError: true,
              result: "boom",
            },
          },
        ],
      },
    ];

    const html = renderInspector();
    expect(html).toContain("deploy-fail retries");
    expect(html).toContain("TIMELINE");
    expect(html).toContain("2 calls · 1 turn");
    expect(html).toContain("Turn 1");
    expect(html).toContain("why did my deploy fail?");
    expect(html).toContain("tool · shell.run");
    expect(html).toContain("assistant · glm-5p3-flash");
  });

  test("shows the conversation panel when no call is selected", () => {
    const t0 = Date.parse("2026-12-08T14:00:00Z");
    contextStub = {
      data: {
        conversationId: "conv-default",
        conversationKey: null,
        messageId: null,
        conversationKind: "standard",
        conversationTotalEstimatedCostUsd: 1.28,
        logs: [
          {
            id: "log-1",
            createdAt: t0,
            requestPayload: null,
            responsePayload: null,
            summary: { model: "glm-5p3-flash", durationMs: 100 },
          },
        ],
        memoryRecall: null,
        memoryV2Activation: null,
      },
      isLoading: false,
      isError: false,
      error: null,
      refetch: () => {},
    };
    messageListStub = [
      {
        id: "u1",
        role: "user",
        timestamp: new Date(t0).toISOString(),
        contentBlocks: [{ type: "text", text: "hello" }],
      },
    ];

    const html = renderInspector();
    expect(html).toContain("Conversation");
    expect(html).toContain("$1.28 total");
  });
});
