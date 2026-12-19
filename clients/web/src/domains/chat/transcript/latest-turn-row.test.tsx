import { describe, expect, mock, test } from "bun:test";

mock.module("@/domains/chat/components/chat-markdown-message", () => ({
  ChatMarkdownMessage: ({ content }: { content: string }) => (
    <div data-testid="markdown">{content}</div>
  ),
}));

mock.module(
  "@/domains/chat/components/message-hover-actions/message-hover-actions",
  () => ({
    MessageHoverActions: () => <div data-testid="hover-actions" />,
  }),
);

mock.module("@/domains/chat/components/tool-call-chip/tool-call-chip", () => ({
  ToolCallChip: () => <div data-testid="tool-call-chip" />,
}));

mock.module("@/components/assistant/surfaces", () => ({
  SurfaceRouter: () => <div data-testid="surface-router" />,
}));

mock.module(
  "@/domains/chat/components/chat-attachments/message-attachments",
  () => ({
    MessageAttachments: () => <div data-testid="message-attachments" />,
  }),
);

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { DisplayMessage } from "@/domains/chat/types/types";
import type {
  MessageItem,
  TranscriptItem,
} from "@/domains/chat/transcript/types";

const { LatestTurnRow } =
  await import("@/domains/chat/transcript/latest-turn-row");

import { textBody } from "@/domains/chat/utils/message-test-helpers";
function userMessageItem(id: string, content: string): MessageItem {
  const msg: DisplayMessage = {
    id,
    role: "user",
    ...textBody(content),
  };
  return { kind: "message", key: id, message: msg };
}

function assistantMessageItem(id: string, content: string): MessageItem {
  const msg: DisplayMessage = {
    id,
    role: "assistant",
    ...textBody(content),
  };
  return { kind: "message", key: id, message: msg };
}

const noop = () => {};

// The row tree reads daemon config and attachment blobs over react-query;
// these tests pin markup structure, so serve the queries a quiet client.
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const withQueryClient = (children: React.ReactNode) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const sharedProps = {
  onSurfaceAction: noop,
  onSecretSubmit: noop,
  onConfirmationDecision: noop,
};

describe("LatestTurnRow render order", () => {
  test("anchor first, then responseItems in order", () => {
    const anchor = userMessageItem("u1", "ANCHOR_CONTENT");
    const responseItems: TranscriptItem[] = [
      assistantMessageItem("a1", "FIRST_RESPONSE"),
      assistantMessageItem("a2", "SECOND_RESPONSE"),
    ];
    const html = renderToStaticMarkup(
      withQueryClient(
        <LatestTurnRow
          anchorMessage={anchor}
          responseItems={responseItems}
          {...sharedProps}
        />,
      ),
    );

    const anchorIdx = html.indexOf("ANCHOR_CONTENT");
    const firstIdx = html.indexOf("FIRST_RESPONSE");
    const secondIdx = html.indexOf("SECOND_RESPONSE");

    expect(anchorIdx).toBeGreaterThanOrEqual(0);
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(secondIdx).toBeGreaterThanOrEqual(0);

    expect(anchorIdx).toBeLessThan(firstIdx);
    expect(firstIdx).toBeLessThan(secondIdx);
  });

  test("no avatar slot / latest-edge sentinel rendered (both live in Transcript)", () => {
    const anchor = userMessageItem("u1", "hello");
    const html = renderToStaticMarkup(
      withQueryClient(
        <LatestTurnRow
          anchorMessage={anchor}
          responseItems={[]}
          {...sharedProps}
        />,
      ),
    );
    expect(html).not.toContain('data-latest-assistant-avatar="true"');
    expect(html).not.toContain('data-latest-edge="true"');
  });

  test("data-latest-turn marker stays on the root", () => {
    const anchor = userMessageItem("u1", "hello");
    const html = renderToStaticMarkup(
      withQueryClient(
        <LatestTurnRow
          anchorMessage={anchor}
          responseItems={[]}
          {...sharedProps}
        />,
      ),
    );
    expect(html).toContain('data-latest-turn="true"');
  });
});
