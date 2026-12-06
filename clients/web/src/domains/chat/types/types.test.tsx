/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The Connect card must not move while the user is connecting.
 *
 * Moving it between the transcript tree and the composer tree unmounts the
 * affordance and mounts a new one. The affordance owns the OAuth flow, so that
 * cancels the loopback poll and discards the manual paste state, and the
 * replacement starts back at `idle` with no way to finish a sign-in already in
 * progress. The user sending another message is exactly what would move it,
 * and they can do that while a tab is away at the consent screen.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";

import type { DisplayMessage } from "@/domains/chat/types/types";

import { spyOn } from "bun:test";
import { fireEvent, render, screen, within } from "@testing-library/react";




let mockMessages: DisplayMessage[] = [];
mock.module("@/domains/chat/transcript/use-transcript-messages", () => ({
  useTranscriptMessages: () => mockMessages,
}));

const { useInteractionStore } =
  await import("@/domains/chat/interaction-store");
const { useConversationStore } = await import("@/stores/conversation-store");
const { useAcpConnectPlacement } =
  await import("@/domains/chat/hooks/use-acp-connect-placement");

const ANCHOR = "tool-anchor";

function assistantWithAnchor(): DisplayMessage {
  return {
    id: "a1",
    role: "assistant",
    content: "",
    toolCalls: [{ id: ANCHOR, name: "acp_spawn" }],
  } as any;
}

function userMessage(id: string): DisplayMessage {
  return { id, role: "user", content: "anything" } as any;
}

beforeEach(() => {
  mockMessages = [assistantWithAnchor()];
  useConversationStore.setState({ activeConversationId: "conv-1" } as never);
  useInteractionStore.setState({
    pendingAcpConnect: {
      toolUseId: ANCHOR,
      reason: "auth_required",
      conversationId: "conv-1",
    },
    dismissedAcpConnectToolUseIds: new Set<string>(),
    acpConnectFlowActive: false,
    acpConnectPlacement: null,
  });
});

afterEach(() => {
  cleanup();
});

describe("useAcpConnectPlacement: holding position during a flow", () => {
  test("a new user message docks the card when no flow is running", () => {
    const { result, rerender } = renderHook(() => useAcpConnectPlacement());
    expect(result.current).toBe("inline");

    mockMessages = [assistantWithAnchor(), userMessage("u2")];
    rerender();

    expect(result.current).toBe("docked");
  });

  test("a new user message does not move the card mid-flow", () => {
    const { result, rerender } = renderHook(() => useAcpConnectPlacement());
    expect(result.current).toBe("inline");

    useInteractionStore.getState().setAcpConnectFlowActive(true);
    mockMessages = [assistantWithAnchor(), userMessage("u2")];
    rerender();

    expect(result.current).toBe("inline");
  });

  test("the card moves once the flow is over", () => {
    const { result, rerender } = renderHook(() => useAcpConnectPlacement());
    useInteractionStore.getState().setAcpConnectFlowActive(true);
    mockMessages = [assistantWithAnchor(), userMessage("u2")];
    rerender();
    expect(result.current).toBe("inline");

    useInteractionStore.getState().setAcpConnectFlowActive(false);
    rerender();

    expect(result.current).toBe("docked");
  });

  test("a different prompt is placed on its own merits, not the last one's", () => {
    const { result, rerender } = renderHook(() => useAcpConnectPlacement());
    useInteractionStore.getState().setAcpConnectFlowActive(true);
    rerender();
    expect(result.current).toBe("inline");

    // A newer failure raises a prompt whose anchor is not in the transcript.
    useInteractionStore.setState({
      pendingAcpConnect: {
        toolUseId: "tool-other",
        reason: "auth_required",
        conversationId: "conv-1",
      },
    });
    rerender();

    expect(result.current).toBe("docked");
  });
});

// merged from clients/web/src/domains/chat/components/chat-attachments/camera-frame-grid-gallery.test.tsx
function camera_frame_grid_gallery__frames(
  duplicateIds: boolean,
): DisplayMessage[] {
  return makeImageAttachments(4).map((attachment, index) => ({
    id: `frame-${index}`,
    role: "user",
    textSegments: ["(camera frame)"],
    timestamp: index * 5_000,
    attachments: [
      duplicateIds ? { ...attachment, id: "rehydrated:0" } : attachment,
    ],
  }));
}

function camera_frame_grid_gallery__renderGrid(
  initialFrames: DisplayMessage[],
) {
  const client = new QueryClient();
  const ui = (messages: DisplayMessage[]) => (
    <QueryClientProvider client={client}>
      <CameraFrameGrid camera_frame_grid_gallery__frames={messages} />
    </QueryClientProvider>
  );
  const result = render(ui(initialFrames));
  return {
    ...result,
    rerender: (messages: DisplayMessage[]) => result.rerender(ui(messages)),
  };
}

afterEach(cleanup);

describe("CameraFrameGrid gallery updates", () => {
  for (const duplicateIds of [false, true]) {
    test.each(["pending hydration", "history prepend"])(
      `keeps the opened frame through %s with ${duplicateIds ? "duplicate legacy" : "distinct"} attachment ids`,
      (update) => {
        const initial =
          camera_frame_grid_gallery__frames(duplicateIds).slice(2);
        if (update === "pending hydration") {
          initial.unshift(
            ...camera_frame_grid_gallery__frames(duplicateIds)
              .slice(0, 2)
              .map((frame) => ({
                ...frame,
                attachments: [],
              })),
          );
        }
        const { container, rerender } =
          camera_frame_grid_gallery__renderGrid(initial);
        fireEvent.click(
          container.querySelector<HTMLElement>(
            '[data-message-id="frame-3"] div[role="button"]',
          )!,
        );
        expect(
          within(screen.getByRole("dialog")).getByText("2 / 2"),
        ).toBeTruthy();

        const firstUpdate =
          camera_frame_grid_gallery__frames(duplicateIds).slice(1);
        if (update === "pending hydration") {
          firstUpdate.unshift({
            ...camera_frame_grid_gallery__frames(duplicateIds)[0]!,
            attachments: [],
          });
        }
        rerender(firstUpdate);

        const dialog = within(screen.getByRole("dialog"));
        expect(dialog.getByText("3 / 3")).toBeTruthy();
        expect(dialog.getByAltText("photo-3.png").getAttribute("src")).toBe(
          "https://example.com/photo-3.png",
        );
        fireEvent.click(
          dialog.getByRole("button", { name: "Previous attachment" }),
        );
        expect(dialog.getByAltText("photo-2.png")).toBeTruthy();
        expect(dialog.getByText("2 / 3")).toBeTruthy();

        rerender(camera_frame_grid_gallery__frames(duplicateIds));

        expect(dialog.getByAltText("photo-2.png")).toBeTruthy();
        expect(dialog.getByText("3 / 4")).toBeTruthy();
        fireEvent.click(
          dialog.getByRole("button", { name: "Next attachment" }),
        );
        expect(dialog.getByAltText("photo-3.png")).toBeTruthy();
        fireEvent.click(
          dialog.getByRole("button", { name: "Next attachment" }),
        );
        expect(dialog.getByAltText("photo-0.png")).toBeTruthy();
        expect(dialog.getByText("1 / 4")).toBeTruthy();
      },
    );
  }

  test("keeps a failed legacy preview on its frame and downloads its original after hydration", () => {
    const messages = camera_frame_grid_gallery__frames(true);
    const download = spyOn(downloads, "downloadAttachment").mockResolvedValue(
      undefined,
    );
    try {
      const { container, rerender } = camera_frame_grid_gallery__renderGrid([
        { ...messages[0]!, attachments: [] },
        ...messages.slice(1),
      ]);
      const failedTile = container.querySelector<HTMLElement>(
        '[data-message-id="frame-2"]',
      )!;
      fireEvent.error(failedTile.querySelector("img")!);
      fireEvent.click(failedTile.querySelector('div[role="button"]')!);

      rerender(messages);

      expect(failedTile.querySelector("img")).toBeNull();
      expect(
        Array.from(container.querySelectorAll("img"), (img) => img.src),
      ).toEqual(
        [0, 1, 3].map((index) => `https://example.com/photo-${index}.png`),
      );
      const dialog = within(screen.getByRole("dialog"));
      expect(dialog.getByText("3 / 4")).toBeTruthy();
      expect(
        dialog.getByText(
          "Preview unavailable. The file content was not preserved in chat history.",
        ),
      ).toBeTruthy();
      fireEvent.click(
        within(failedTile).getByRole("button", {
          name: "Download photo-2.png",
        }),
      );
      expect(download.mock.calls[0]?.[0]).toBe(messages[2]!.attachments![0]);
      expect(download.mock.calls[0]?.[0].id).toBe("rehydrated:0");
      expect(download.mock.calls[0]?.[0].previewUrl).toBe(
        "https://example.com/photo-2.png",
      );
    } finally {
      download.mockRestore();
    }
  });
});

// merged from clients/web/src/domains/chat/components/surfaces/choice-copy-surfaces.test.tsx
// Records the assistant id the surface threads through, so the router → surface
// wiring for workspace file references is assertable without the real renderer.
mock.module("@/domains/chat/components/chat-markdown-message", () => ({
  ChatMarkdownMessage: ({
    content,
    assistantId,
  }: {
    content: string;
    assistantId?: string | null;
  }) => (
    <div data-testid="markdown" data-assistant-id={assistantId ?? ""}>
      {content}
    </div>
  ),
}));

afterAll(() => {
  mock.restore();
});

afterEach(() => {
  cleanup();
});

// The OAuth connect surface reads `useQueryClient()` to refresh the connections
// list after a successful connect, so its renders need a provider. The returned
// `invalidateQueries` spy lets tests assert the cache refresh (or its absence).
function choice_copy_surfaces__makeSurface(
  overrides: Partial<Surface>,
): Surface {
  return {
    surfaceId: "surface-1",
    surfaceType: "choice",
    data: {},
    ...overrides,
  };
}

describe("ChoiceSurface", () => {
  test("highlights recommended options and commits single-select choices on click", () => {
    const onAction = mock(() => {});
    const { getByRole, getByText } = render(
      <ChoiceSurface
        surface={choice_copy_surfaces__makeSurface({
          title: "Pick an outcome",
          data: {
            description: "Choose the best next move.",
            options: [
              {
                id: "inbox",
                title: "Clean up my inbox",
                description: "Archive noise and surface the important threads.",
                recommended: true,
                data: { outcome: "inbox_cleanup" },
              },
              { id: "calendar", title: "Plan my week" },
            ],
          },
        })}
        onAction={onAction}
      />,
    );

    expect(getByText("Recommended")).toBeTruthy();
    // Single-select options are radios in a group named by the surface title.
    expect(getByRole("radiogroup", { name: "Pick an outcome" })).toBeTruthy();
    const recommended = getByRole("radio", { name: /clean up my inbox/i });
    expect(recommended.className).toContain("bg-[var(--primary-base)]/10");
    expect(recommended.className).not.toContain("bg-[var(--surface-overlay)]");

    fireEvent.click(recommended);

    expect(onAction).toHaveBeenCalledWith("surface-1", "inbox", {
      choiceId: "inbox",
      choiceTitle: "Clean up my inbox",
      selectedIds: ["inbox"],
      selectedTitles: ["Clean up my inbox"],
      choiceDescription: "Archive noise and surface the important threads.",
      recommended: true,
      outcome: "inbox_cleanup",
    });
  });

  test("multi-select choices require an explicit submit action", () => {
    const onAction = mock(() => {});
    const { getByRole } = render(
      <ChoiceSurface
        surface={choice_copy_surfaces__makeSurface({
          data: {
            selectionMode: "multiple",
            submitLabel: "Run these",
            options: [
              { id: "inbox", title: "Clean up my inbox" },
              { id: "calendar", title: "Plan my week" },
            ],
          },
        })}
        onAction={onAction}
      />,
    );

    const submit = getByRole("button", { name: /run these/i });
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(getByRole("checkbox", { name: /clean up my inbox/i }));
    fireEvent.click(getByRole("checkbox", { name: /plan my week/i }));
    expect((submit as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(submit);

    expect(onAction).toHaveBeenCalledWith("surface-1", "submit", {
      selectedIds: ["inbox", "calendar"],
      selectedTitles: ["Clean up my inbox", "Plan my week"],
      choices: [
        { id: "inbox", title: "Clean up my inbox" },
        { id: "calendar", title: "Plan my week" },
      ],
    });
  });

  test("recommended multi-select options are auto-selected but can be deselected", () => {
    const onAction = mock(() => {});
    const { getByRole } = render(
      <ChoiceSurface
        surface={choice_copy_surfaces__makeSurface({
          data: {
            selectionMode: "multiple",
            submitLabel: "Run these",
            options: [
              { id: "inbox", title: "Clean up my inbox", recommended: true },
              { id: "calendar", title: "Plan my week" },
            ],
          },
        })}
        onAction={onAction}
      />,
    );

    const recommended = getByRole("checkbox", { name: /clean up my inbox/i });
    const submit = getByRole("button", { name: /run these/i });

    expect(recommended.getAttribute("aria-checked")).toBe("true");
    expect(recommended.querySelector("svg")).not.toBeNull();
    expect((submit as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(recommended);
    expect(recommended.getAttribute("aria-checked")).toBe("false");
    expect(recommended.querySelector("svg")).toBeNull();
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("CopyBlockSurface", () => {
  test("renders a visible copy affordance for the block text", async () => {
    const writeText = mock(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { getByRole, getByText } = render(
      <CopyBlockSurface
        surface={choice_copy_surfaces__makeSurface({
          surfaceType: "copy_block",
          data: {
            label: "Port prompt",
            text: "Paste this into another assistant.",
          },
        })}
        onAction={() => {}}
      />,
    );

    expect(getByText("Paste this into another assistant.")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: "Copy" }));

    // `handleCopy` awaits the clipboard write before flipping to "Copied", so
    // the label lands a microtask after `writeText` is called — both
    // assertions have to sit inside the same retry.
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "Paste this into another assistant.",
      );
      expect(getByRole("button", { name: "Copied" })).toBeTruthy();
    });
  });
});

describe("SurfaceRouter", () => {
  test("threads the owning assistant id into the surface's markdown", () => {
    const { getByTestId } = render(
      <SurfaceRouter
        surface={choice_copy_surfaces__makeSurface({
          data: {
            description: "See [the report](cadet://workspace/report.pdf).",
            options: [{ id: "inbox", title: "Clean up my inbox" }],
          },
        })}
        onAction={() => {}}
        assistantId="asst-owner"
      />,
    );

    expect(getByTestId("markdown").getAttribute("data-assistant-id")).toBe(
      "asst-owner",
    );
  });

  test("collapses completed choice surfaces into a completion chip", () => {
    const { queryByText, getByText } = render(
      <SurfaceRouter
        surface={choice_copy_surfaces__makeSurface({
          completed: true,
          completionSummary: 'User chose: "Clean up my inbox"',
          data: {
            options: [{ id: "inbox", title: "Clean up my inbox" }],
          },
        })}
        onAction={() => {}}
      />,
    );

    expect(queryByText("Clean up my inbox")).toBeNull();
    expect(getByText('User chose: "Clean up my inbox"')).toBeTruthy();
  });

  test("collapses completed OAuth connect surfaces into a completion chip", () => {
    const { queryByText, getByText } = render(
      <SurfaceRouter
        surface={choice_copy_surfaces__makeSurface({
          surfaceType: "oauth_connect",
          completed: true,
          completionSummary: "Connected Google: user@example.com",
          data: {
            providerKey: "google",
            displayName: "Google",
          },
        })}
        onAction={() => {}}
      />,
    );

    expect(queryByText("Connect Google")).toBeNull();
    expect(getByText("Connected Google: user@example.com")).toBeTruthy();
  });
});

// merged from clients/web/src/domains/chat/components/surfaces/wake-card.test.tsx
/**
 * Tests for the wake card's transcript treatment: recap on the card, the rest
 * behind "View details".
 *
 * What the card must NOT show is as much the point as what it shows, so the
 * run detail and the source are asserted absent rather than only the recap
 * asserted present.
 */

const wake_card__WAKE_BODY = [
  '[workflow "Classify observed subscriber use cases" completed]',
  "Run 387bfa70-4ba4-47be-b223-10922bf740cc finished with status: completed.",
  "Agents spawned: 1. Tokens: 608 in / 213 out.",
].join("\n");

function wake_card__wakeSurface(): Surface {
  return {
    surfaceId: "wake-conv-1-1757000000000",
    surfaceType: "card",
    title: "Conversation Woke",
    data: {
      title: "Conversation Woke",
      body: wake_card__WAKE_BODY,
      metadata: [{ label: "Source", value: "workflow_completed" }],
    },
  };
}

afterEach(() => {
  cleanup();
  useViewerStore.getState().closeWakeDetail();
});

describe("wake card", () => {
  test("titles the card by what woke it, not by the wake", () => {
    render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );

    // THEN the trigger names the card, and the daemon's own title is gone
    screen.getByText("Workflow finished");
    expect(screen.queryByText("Conversation Woke")).toBeNull();
  });

  test("falls back to a true generic title for an unlisted source", () => {
    const surface = wake_card__wakeSurface();
    surface.data = {
      ...surface.data,
      metadata: [{ label: "Source", value: "something-new" }],
    } as never;

    render(<CardSurface surface={surface} onAction={() => {}} />);

    screen.getByText("Ran on its own");
  });

  test("shows the recap instead of the raw hint", () => {
    // WHEN a wake card renders
    const { container } = render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );

    // THEN the workflow's own name stands alone, without the run detail and
    // without repeating the category the title already carries
    screen.getByText("Classify observed subscriber use cases");
    expect(container.innerHTML).not.toContain("387bfa70");
    expect(container.innerHTML).not.toContain("Tokens");
  });

  test("keeps the source off the card", () => {
    render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );

    expect(screen.queryByText("Source")).toBeNull();
    expect(screen.queryByText("workflow_completed")).toBeNull();
  });

  test("draws no border, unlike its sibling surfaces", () => {
    const { container } = render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );

    expect(container.querySelector(".border-transparent")).not.toBeNull();
  });

  test("View details hands the whole payload to the side panel", () => {
    // GIVEN a rendered wake card
    render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );

    // WHEN the user asks for the detail
    fireEvent.click(screen.getByText("View details"));

    // THEN the panel opens holding what the card left out
    const viewer = useViewerStore.getState();
    expect(viewer.mainView).toBe("wake-detail");
    expect(viewer.activeWakeDetail?.body).toContain("387bfa70");
    expect(viewer.activeWakeDetail?.metadata).toEqual([
      { label: "Source", value: "workflow_completed" },
    ]);
    // The panel is titled the same way the card is, so the two agree.
    expect(viewer.activeWakeDetail?.title).toBe("Workflow finished");
  });

  test("View details is the trigger the phone's detail sheet returns to", () => {
    render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );
    const button = screen.getByText("View details").closest("button");

    fireEvent.click(screen.getByText("View details"));

    // The sheet rises from this button and hands focus back to it on close,
    // the way it does for every other activity detail.
    expect(button?.hasAttribute("data-detail-sheet-trigger")).toBe(true);
  });

  test("closing the panel restores the view behind it", () => {
    render(
      <CardSurface surface={wake_card__wakeSurface()} onAction={() => {}} />,
    );
    fireEvent.click(screen.getByText("View details"));

    useViewerStore.getState().closeWakeDetail();

    expect(useViewerStore.getState().mainView).toBe("chat");
    expect(useViewerStore.getState().activeWakeDetail).toBeNull();
  });

  test("a card that is not a wake keeps its metadata and body", () => {
    // GIVEN an ordinary card surface carrying the same shape
    const surface: Surface = {
      surfaceId: "card-access-request",
      surfaceType: "card",
      data: {
        title: "Access Request",
        body: "Alice asked for access.",
        metadata: [{ label: "Source", value: "Slack" }],
      },
    };

    render(<CardSurface surface={surface} onAction={() => {}} />);

    // THEN nothing is folded away
    screen.getByText("Alice asked for access.");
    screen.getByText("Source");
    screen.getByText("Slack");
    expect(screen.queryByText("View details")).toBeNull();
  });
});

// merged from clients/web/src/domains/chat/transcript/transcript-thinking-shimmer.test.tsx
/**
 * End-to-end wiring regression for the streaming "Thinking" shimmer: while the
 * turn phase is in flight, an assistant message whose body is a live reasoning
 * run must render its inline thinking link THROUGH the shimmer treatment —
 * exercising the real chain `useTurnStore.phase` → `LatestTurnRow`
 * (`isStreaming`) → `TranscriptRow` → `TranscriptMessageBody`
 * (`isStreaming && isLastGroup`) → `SingleActivity` (`shimmerLabel`) →
 * `StreamingShimmerText`. The component-level suites each mock a neighbor in
 * this chain, so none of them can catch a broken handoff between layers.
 *
 * Client-side `render` (not static markup) is load-bearing: zustand resolves
 * `useSyncExternalStore`'s server snapshot to the store's INITIAL state, so a
 * static render can never observe a test-injected turn phase.
 */

// The Inspect-availability gate reads live daemon config over react-query;
// this suite pins the shimmer wiring, not the gate, so hold the door open.
mock.module("@/domains/chat/inspector/use-inspect-available", () => ({
  useInspectAvailable: () => true,
}));

mock.module("@/domains/chat/components/chat-markdown-message", () => ({
  ChatMarkdownMessage: ({ content }: { content: string }) => (
    <div data-testid="markdown">{content}</div>
  ),
}));

mock.module(
  "@/domains/chat/components/message-hover-actions/message-hover-actions",
  () => ({
    // The stub keeps the real hover chrome out of the wiring assertions but
    // must still render the `workSummary` slot — the settled quiet turn
    // mounts its "Worked for" summary control through it.
    MessageHoverActions: ({ workSummary }: { workSummary?: ReactNode }) => (
      <div data-testid="hover-actions">{workSummary}</div>
    ),
  }),
);

mock.module("@/domains/chat/components/tool-call-chip/tool-call-chip", () => ({
  ToolCallChip: () => <div data-testid="tool-call-chip" />,
}));

mock.module("@/domains/chat/components/streaming-shimmer-text", () => ({
  AVATAR_ACCENT: "currentColor",
  SPREAD_MID_RATIO: 0.72,
  SWEEP_ANGLE: 106,
  SWEEP_DURATION_MS: 1500,
  buildBandGradient: () => "none",
  shimmerStopsForAccent: () => [],
  StreamingShimmerText: ({
    children,
    "data-testid": dataTestId,
  }: {
    children: string;
    "data-testid"?: string;
  }) => <span data-testid={dataTestId ?? "streaming-shimmer"}>{children}</span>,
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

// ---------------------------------------------------------------------------
// Subjects under test — imported AFTER mocks are registered.
// ---------------------------------------------------------------------------

const { LatestTurnRow } =
  await import("@/domains/chat/transcript/latest-turn-row");
const { INITIAL_TURN_STATE, useTurnStore } =
  await import("@/domains/chat/turn-store");
const { textBody, thinkingBodyWithBlocks } =
  await import("@/domains/chat/utils/message-test-helpers");

function transcript_thinking_shimmer__userItem(
  id: string,
  content: string,
): MessageItem {
  const msg: DisplayMessage = { id, role: "user", ...textBody(content) };
  return { kind: "message", key: id, message: msg };
}

function transcript_thinking_shimmer__assistantThinkingItem(
  id: string,
  reasoning: string,
): MessageItem {
  const msg: DisplayMessage = {
    id,
    role: "assistant",
    ...thinkingBodyWithBlocks(reasoning),
  };
  return { kind: "message", key: id, message: msg };
}

function transcript_thinking_shimmer__assistantToolThenThinkingItem(
  id: string,
): MessageItem {
  const msg: DisplayMessage = {
    id,
    role: "assistant",
    contentBlocks: [
      {
        type: "tool_use",
        toolCall: {
          id: "tc-complete",
          name: "bash",
          input: { command: "date" },
          completedAt: 1,
        },
      },
      { type: "text", text: "\n" },
      { type: "thinking", thinking: "Preparing the next step" },
    ],
  };
  return { kind: "message", key: id, message: msg };
}

const transcript_thinking_shimmer__noop = () => {};
const transcript_thinking_shimmer__sharedProps = {
  onSurfaceAction: transcript_thinking_shimmer__noop,
};

function transcript_thinking_shimmer__renderTurn(
  responseItem: MessageItem = transcript_thinking_shimmer__assistantThinkingItem(
    "a1",
    "live reasoning so far",
  ),
) {
  return render(
    <LatestTurnRow
      anchorMessage={transcript_thinking_shimmer__userItem(
        "u1",
        "do the thing",
      )}
      responseItems={[responseItem]}
      {...transcript_thinking_shimmer__sharedProps}
    />,
  );
}

afterEach(() => {
  cleanup();
  useTurnStore.setState({ ...INITIAL_TURN_STATE });
});

describe("streaming thinking shimmer wiring", () => {
  test("phase 'thinking' → the inline thinking link renders through the shimmer", () => {
    useTurnStore.setState({ phase: "thinking" });
    const { getByTestId, getByText } =
      transcript_thinking_shimmer__renderTurn();
    expect(getByTestId("thought-process-link")).toBeTruthy();
    expect(getByTestId("thought-process-loading")).toBeTruthy();
    expect(getByText("Thinking")).toBeTruthy();
  });

  test("phase 'streaming' → still shimmering", () => {
    useTurnStore.setState({ phase: "streaming" });
    const { getByTestId } = transcript_thinking_shimmer__renderTurn();
    expect(getByTestId("thought-process-loading")).toBeTruthy();
  });

  test("idle turn → static 'Thinking' label, no shimmer", () => {
    useTurnStore.setState({ phase: "idle" });
    const { getByTestId, queryByTestId, getByText } =
      transcript_thinking_shimmer__renderTurn();
    expect(getByTestId("thought-process-link")).toBeTruthy();
    expect(queryByTestId("thought-process-loading")).toBeNull();
    expect(getByText("Thinking")).toBeTruthy();
  });

  test("awaiting user input → static 'Thinking' label, no shimmer", () => {
    useTurnStore.setState({ phase: "awaiting_user_input" });
    const { getByTestId, queryByTestId, getByText } =
      transcript_thinking_shimmer__renderTurn();
    expect(getByTestId("thought-process-link")).toBeTruthy();
    expect(queryByTestId("thought-process-loading")).toBeNull();
    expect(getByText("Thinking")).toBeTruthy();
  });

  test("completed tool plus blank plus active thinking keeps the quiet line shimmering", () => {
    useTurnStore.setState({ phase: "thinking" });
    const { getByTestId, queryByTestId } =
      transcript_thinking_shimmer__renderTurn(
        transcript_thinking_shimmer__assistantToolThenThinkingItem(
          "a-tool-thinking",
        ),
      );

    // The merged tool + thinking run renders as the live quiet line: the
    // completed tool's step names the work, the label shimmers, and no
    // settled summary competes with it.
    const line = getByTestId("quiet-turn-progress");
    expect(line.textContent).toContain("Using Terminal");
    expect(getByTestId("thought-process-loading")).toBeTruthy();
    expect(queryByTestId("quiet-turn-work-summary")).toBeNull();
  });

  test("the same merged run settles onto its work summary while awaiting user input", () => {
    useTurnStore.setState({ phase: "awaiting_user_input" });
    const { getByTestId, queryByTestId } =
      transcript_thinking_shimmer__renderTurn(
        transcript_thinking_shimmer__assistantToolThenThinkingItem(
          "a-tool-thinking-settled",
        ),
      );

    // Settled, the shimmering line is gone; the summary control speaks the
    // run's outcome instead.
    expect(getByTestId("quiet-turn-work-summary")).toBeTruthy();
    expect(queryByTestId("quiet-turn-progress")).toBeNull();
    expect(queryByTestId("thought-process-loading")).toBeNull();
  });
});

// merged from clients/web/src/domains/chat/transcript/transcript-camera-frame-projection.test.tsx
// The Inspect-availability gate reads live daemon config over react-query;
// this suite pins frame projection, not the gate, so hold the door open.
mock.module("@/domains/chat/inspector/use-inspect-available", () => ({
  useInspectAvailable: () => true,
}));

afterEach(cleanup);

const transcript_camera_frame_projection__frames: DisplayMessage[] = [
  "f1",
  "f2",
  "f3",
].map((id) => ({
  id,
  role: "user",
  isCameraFrame: true,
  ...textBody("(camera frame)"),
}));
const transcript_camera_frame_projection__utterance: DisplayMessage = {
  id: "speech",
  role: "user",
  ...textBody("What is this?"),
};

function transcript_camera_frame_projection__renderProjection(
  messages: DisplayMessage[],
) {
  const items = buildTranscriptItems({
    messages,
    pendingSecret: null,
    pendingConfirmation: null,
    isThinking: false,
  });
  return render(
    <>
      {items.map((item) => (
        <TranscriptRow key={item.key} item={item} onSurfaceAction={() => {}} />
      ))}
    </>,
  );
}

function transcript_camera_frame_projection__expectEveryTile(
  container: HTMLElement,
) {
  expect(container.querySelectorAll('[role="img"]')).toHaveLength(
    transcript_camera_frame_projection__frames.length,
  );
  for (const frame of transcript_camera_frame_projection__frames) {
    const matches = container.querySelectorAll(`#msg-${frame.id}`);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.querySelector('[role="img"]')).toBeTruthy();
  }
  const first = container.querySelector("#msg-f1")!;
  const second = container.querySelector("#msg-f2")!;
  const third = container.querySelector("#msg-f3")!;
  expect(
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    second.compareDocumentPosition(third) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(container.textContent).not.toContain("(camera frame)");
}

describe("camera frame projection through TranscriptRow", () => {
  test("a standalone projected run renders every tile once", () => {
    const { container } = transcript_camera_frame_projection__renderProjection(
      transcript_camera_frame_projection__frames,
    );
    transcript_camera_frame_projection__expectEveryTile(container);
  });

  test.each([
    { name: "deleted user", props: { deletedAt: 0 } },
    {
      name: "reaction",
      props: {
        reaction: { emoji: "🎉", op: "added", targetMessageId: "target-123" },
      },
    },
    { name: "system card", props: { isSystemCard: true } },
    { name: "silent user", props: { isNoResponse: true } },
    {
      name: "Slack reaction",
      props: {
        slackMessage: {
          channelId: "channel-123",
          channelTs: "1",
          eventKind: "reaction",
          reaction: { emoji: "🎉", op: "added", targetChannelTs: "0" },
        },
      },
    },
    { name: "assistant", props: { role: "assistant" } },
  ] satisfies { name: string; props: Partial<DisplayMessage> }[])(
    "keeps every frame visible around $name",
    ({ props }) => {
      const special: DisplayMessage = {
        id: "special",
        role: "user",
        isCameraFrame: true,
        ...textBody("Status"),
        ...props,
      };
      const { container, getByText } =
        transcript_camera_frame_projection__renderProjection([
          transcript_camera_frame_projection__frames[0]!,
          transcript_camera_frame_projection__frames[1]!,
          special,
          transcript_camera_frame_projection__frames[2]!,
          transcript_camera_frame_projection__utterance,
        ]);
      transcript_camera_frame_projection__expectEveryTile(container);
      expect(
        getByText("What is this?")
          .closest(".rounded-lg")!
          .contains(container.querySelector("#msg-f3")),
      ).toBe(true);
    },
  );

  test("hidden notifications and queued rows leave one visible transcript_camera_frame_projection__utterance group", () => {
    const hidden: DisplayMessage[] = [
      { id: "hidden-subagent", role: "user", isSubagentNotification: true },
      { id: "hidden-acp", role: "user", isAcpNotification: true },
      {
        id: "hidden-background",
        role: "user",
        isBackgroundEventNotification: true,
      },
      { id: "hidden-queued", role: "user", queueStatus: "queued" },
    ];
    const { container, getByText } =
      transcript_camera_frame_projection__renderProjection([
        transcript_camera_frame_projection__frames[0]!,
        ...hidden,
        ...transcript_camera_frame_projection__frames.slice(1),
        transcript_camera_frame_projection__utterance,
      ]);
    transcript_camera_frame_projection__expectEveryTile(container);
    const bubble = getByText("What is this?").closest(".rounded-lg")!;
    for (const frame of transcript_camera_frame_projection__frames) {
      expect(bubble.contains(container.querySelector(`#msg-${frame.id}`))).toBe(
        true,
      );
    }
    for (const message of hidden) {
      expect(container.querySelector(`#msg-${message.id}`)).toBeNull();
    }
  });
});
