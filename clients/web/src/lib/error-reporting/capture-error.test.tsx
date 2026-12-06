import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";

import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { useViewerStore } from "@/stores/viewer-store";
import type { DocumentContent } from "@/types/document-types";
import { client as daemonClient } from "@/generated/daemon/client.gen";
import type * as ErrorCapture from "@/lib/error-reporting/capture-error";
import { viewportAxesStub } from "@/hooks/viewport-axes.test-helper";

import type * as Editor from "../../domains/chat/components/tiptap-document-editor";
import type { DocumentViewerContainerHandle } from "../../domains/chat/components/document-viewer-container";
import { useOpenDocumentFromChat } from "../../domains/chat/hooks/use-open-app-from-chat";
import { useSetupLocalAssistant } from "@/testing/use-setup-local-assistant";

const original: DocumentContent = {
  success: true,
  surfaceId: "surface-1",
  conversationId: "conv-1",
  title: "Notes",
  content: "Original body",
  wordCount: 2,
  createdAt: 1,
  updatedAt: 1,
};
let saved: DocumentContent;
let pendingWrite: Promise<void> | undefined;
let finishPendingWrite: (() => void) | undefined;

function holdWrite() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  pendingWrite = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  finishPendingWrite = resolve;
  return { resolve, reject };
}
const load = mock(async () => ({ data: { ...saved } }));
const write = mock(
  async ({ body }: { body: { content: string; title: string } }) => {
    await pendingWrite;
    saved = { ...saved, ...body };
    return { data: { success: true } };
  },
);
mock.module(
  "@/lib/error-reporting/capture-error",
  (): Partial<typeof ErrorCapture> => ({ captureError: mock(() => {}) }),
);
const comments = await import("../../domains/chat/api/document-comments");
mock.module(
  "../../domains/chat/api/document-comments",
  (): Partial<typeof comments> => ({
    ...comments,
    fetchComments: async () => [],
  }),
);
mock.module(
  "../../domains/chat/components/tiptap-document-editor",
  (): Partial<typeof Editor> => ({
    TiptapDocumentEditor: ({ content, editable, onContentChange }) => {
      const input = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        if (input.current) {
          input.current.value = content;
        }
      }, [content]);
      return (
        <textarea
          ref={input}
          aria-label="Document body"
          defaultValue={content}
          disabled={!editable}
          onChange={(event) => onContentChange?.(event.target.value)}
        />
      );
    },
  }),
);
const { useDocumentConversationRoute } =
  await import("../../domains/chat/hooks/use-document-conversation-route");
const { DocumentChatContent } =
  await import("../../domains/chat/components/document-chat-content");
const { DocumentViewerPage } =
  await import("../../domains/chat/document-viewer-page");
const viewport = viewportAxesStub();
let entryMode: "conversation" | "recovery" | "standalone";

function DocumentSession() {
  const route = useDocumentConversationRoute();
  const openDocument = useOpenDocumentFromChat(
    "assistant-1",
    useViewerStore.getState().closeChatInfo,
  );
  const document = useViewerStore.use.openedDocumentState();
  const editorRef = useRef<DocumentViewerContainerHandle>(null);
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate("/assistant/library")}>
        Leave session
      </button>
      <button onClick={route.viewConversation}>View conversation</button>
      <button
        onClick={() => {
          useViewerStore.getState().openChatInfo({
            conversationId: "conv-1",
          });
          void openDocument("surface-1");
        }}
      >
        Open from Chat Info
      </button>
      <DocumentChatContent
        assistantId="assistant-1"
        surfaceId={route.surfaceId}
        document={document}
        loading={route.isLoading}
        error={route.error}
        editorRef={editorRef}
        onClose={route.closeDocument}
        onRetry={route.reloadDocument}
        onSubmitFeedback={() => {}}
      />
    </>
  );
}

function Library() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate(-1)}>Back</button>
      <button onClick={() => navigate("/assistant/documents/surface-1")}>
        Open document
      </button>
    </>
  );
}

const selection = useResolvedAssistantStore.getState();
const viewer = useViewerStore.getState();
let queryClient: QueryClient;
beforeEach(() => {
  saved = { ...original };
  pendingWrite = undefined;
  finishPendingWrite = undefined;
  entryMode = "conversation";
  load.mockClear();
  write.mockClear();
  useSetupLocalAssistant("assistant-1");
  useViewerStore.setState({
    mainView: "chat",
    openedDocumentState: null,
    activeDocumentTarget: null,
  });
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  spyOn(daemonClient, "get").mockImplementation((async (options: {
    url: string;
  }) => {
    if (options.url.endsWith("/documents/{id}")) {
      return load();
    }
    if (options.url.endsWith("/conversations/{id}")) {
      return {
        data: { conversation: { id: "conv-1" } },
        response: new Response(null, {
          status: entryMode === "recovery" ? 404 : 200,
        }),
      };
    }
    throw new Error(`Unexpected request: ${options.url}`);
  }) as typeof daemonClient.get);
  spyOn(daemonClient, "post").mockImplementation(
    write as typeof daemonClient.post,
  );
});
afterEach(async () => {
  await act(async () => {
    finishPendingWrite?.();
    cleanup();
  });
  viewport.restore();
  queryClient.clear();
  mock.restore();
  useResolvedAssistantStore.setState(selection, true);
  useViewerStore.setState(viewer, true);
});

function renderSession(mode: typeof entryMode = "conversation") {
  entryMode = mode;
  viewport.set({
    narrow: mode !== "standalone",
    coarsePointer: mode !== "standalone",
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          mode === "conversation"
            ? "/assistant/conversations/conv-1?document=surface-1"
            : "/assistant/documents/surface-1",
        ]}
      >
        <Routes>
          <Route
            path="/assistant/conversations/:conversationId"
            element={<DocumentSession />}
          />
          <Route path="/assistant/library" element={<Library />} />
          <Route
            path="/assistant/documents/:surfaceId"
            element={<DocumentViewerPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("document editor history remount", () => {
  test.each(["debouncing", "in flight"])(
    "Chat Info reopens the same mounted editor with a %s save without loading stale content",
    async (stage) => {
      const { resolve: finishWrite } = holdWrite();
      const page = renderSession();
      const input = await screen.findByRole("textbox", {
        name: "Document body",
      });
      fireEvent.change(input, { target: { value: "Latest local body" } });
      if (stage === "in flight") {
        await waitFor(() => expect(write).toHaveBeenCalledTimes(1), {
          timeout: 10000,
        });
      }
      fireEvent.click(
        screen.getByRole("button", { name: "View conversation" }),
      );
      const snapshot = useViewerStore.getState().openedDocumentState;
      fireEvent.click(
        screen.getByRole("button", { name: "Open from Chat Info" }),
      );
      await act(async () => {});
      expect(load).toHaveBeenCalledTimes(1);
      expect(useViewerStore.getState().openedDocumentState).toBe(snapshot);
      expect(useViewerStore.getState().mainView).toBe("document");
      expect(useViewerStore.getState().activeChatInfo).toBeNull();
      expect(screen.getByRole("textbox", { name: "Document body" })).toBe(
        input,
      );
      await act(async () => finishWrite());
      // The debounced write fires on a real timer, then drains the held
      // write — under CI worker starvation either leg can stall past a
      // 2s budget (10/16/19 headroom pattern).
      await waitFor(() => expect(saved.content).toBe("Latest local body"), {
        timeout: 10000,
      });
      // The store update that repaints the textarea trails the write by a
      // render cycle (content prop → keyed effect). The drain completes on
      // microtasks AFTER act()'s flush window (the held write resolves
      // inside the write mock's continuation), so the repaint's state
      // update can sit unflushed forever under CI worker starvation —
      // waitFor only polls the DOM, it never makes React flush. Pump act
      // on every poll so the pending render actually lands.
      await waitFor(
        async () => {
          await act(async () => {});
          expect((input as HTMLTextAreaElement).value).toBe(
            "Latest local body",
          );
        },
        { timeout: 10000 },
      );
      fireEvent.change(input, {
        target: {
          value: `${(input as HTMLTextAreaElement).value} with another edit`,
        },
      });
      page.unmount();
      await waitFor(
        () => expect(saved.content).toBe("Latest local body with another edit"),
        { timeout: 10000 },
      );
    },
  );

  test.each(["recovery", "standalone"] as const)(
    "%s close and reopen waits for the detached save before editing again",
    async (mode) => {
      const { resolve: finishWrite } = holdWrite();
      const page = renderSession(mode);
      const first = await screen.findByRole("textbox", {
        name: "Document body",
      });
      if (mode === "recovery") {
        expect(
          screen.getByRole("button", { name: "Start a linked conversation" }),
        ).toBeTruthy();
      }
      fireEvent.change(first, { target: { value: "Latest saved body" } });
      fireEvent.click(screen.getByRole("button", { name: "Close document" }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1), {
        timeout: 10000,
      });
      fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      await act(async () => {});
      expect(
        screen.queryByRole("textbox", { name: "Document body" }),
      ).toBeNull();
      expect(load).toHaveBeenCalledTimes(1);
      await act(async () => finishWrite());
      const input = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((input as HTMLTextAreaElement).value).toBe("Latest saved body");
      expect(load).toHaveBeenCalledTimes(2);
      fireEvent.change(input, {
        target: {
          value: `${(input as HTMLTextAreaElement).value} with another edit`,
        },
      });
      page.unmount();
      await waitFor(
        () => expect(saved.content).toBe("Latest saved body with another edit"),
        { timeout: 10000 },
      );
      expect(write).toHaveBeenCalledTimes(2);
    },
  );

  test.each(["conversation", "recovery", "standalone"] as const)(
    "%s retry saves the dirty body retained by a failed unmounted editor",
    async (mode) => {
      const { reject: failWrite } = holdWrite();
      renderSession(mode);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        {
          target: { value: "Unsaved edit" },
        },
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: mode === "conversation" ? "Leave session" : "Close document",
        }),
      );
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1), {
        timeout: 10000,
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: mode === "conversation" ? "Back" : "Open document",
        }),
      );
      await act(async () => failWrite(new Error("offline")));
      const retry = await screen.findByRole("button", {
        name: mode === "conversation" ? "Retry" : "Try again",
      });
      expect(
        screen.queryByRole("textbox", { name: "Document body" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", {
          name: mode === "conversation" ? "Close document" : "Go back",
        }),
      ).toBeTruthy();
      expect(load).toHaveBeenCalledTimes(1);
      pendingWrite = undefined;
      fireEvent.click(retry);
      const input = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((input as HTMLTextAreaElement).value).toBe("Unsaved edit");
      expect(saved.content).toBe("Unsaved edit");
      expect(load).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(2);
    },
  );

  test("leaving while waiting for a prior save cannot load or reopen the document", async () => {
    const { resolve: finishWrite } = holdWrite();
    renderSession();
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      {
        target: { value: "Latest saved body" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Leave session" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1), {
      timeout: 10000,
    });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave session" }));
    await act(async () => finishWrite());
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
    expect(useViewerStore.getState().openedDocumentState).toBeNull();
  });

  test.each(["completed", "in flight"])(
    "returning after a %s save opens the latest body and preserves it on the next edit",
    async (outcome) => {
      const { resolve: finishWrite } = holdWrite();
      const page = renderSession();
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        {
          target: { value: "Latest saved body" },
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Leave session" }));
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1), {
        timeout: 10000,
      });
      if (outcome === "completed") {
        await act(async () => finishWrite());
      }
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      if (outcome === "in flight") {
        await act(async () => {});
        expect(
          screen.queryByRole("textbox", { name: "Document body" }),
        ).toBeNull();
        expect(load).toHaveBeenCalledTimes(1);
        await act(async () => finishWrite());
      }
      const input = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((input as HTMLTextAreaElement).value).toBe("Latest saved body");
      expect(load).toHaveBeenCalledTimes(2);
      fireEvent.change(input, {
        target: {
          value: `${(input as HTMLTextAreaElement).value} with another edit`,
        },
      });
      page.unmount();
      await waitFor(
        () => expect(saved.content).toBe("Latest saved body with another edit"),
        { timeout: 10000 },
      );
      expect(write).toHaveBeenCalledTimes(2);
    },
  );
});

// merged from clients/web/src/domains/chat/components/document-layout-integration.test.tsx
const document_layout_integration__downloadDocumentPdf = mock(
  async (
    _assistantId: string,
    _surfaceId: string,
    _title: string | null | undefined,
  ) => {},
);
mock.module(
  "../../domains/chat/api/surfaces",
  (): Partial<typeof Surfaces> => ({
    document_layout_integration__downloadDocumentPdf,
  }),
);

mock.module(
  "@/lib/error-reporting/capture-error",
  (): Partial<typeof ErrorCapture> => ({
    captureError: mock(() => {}),
  }),
);
mock.module(
  "../../domains/chat/components/progress-stack",
  (): Partial<typeof Progress> => ({ ProgressStack: () => null }),
);
mock.module(
  "../../domains/chat/components/chat-info-panel",
  (): Partial<typeof ChatInfo> => ({
    ChatInfoPanel: ({ onClose }) => {
      const openDocument = useOpenDocumentFromChat(
        useActiveAssistantId(),
        onClose,
      );
      return (
        <>
          <button onClick={onClose}>Close chat info</button>
          <button onClick={() => void openDocument("surface-1")}>
            Reopen from chat info
          </button>
        </>
      );
    },
  }),
);
const document_layout_integration__comments =
  await import("../../domains/chat/api/document-document_layout_integration__comments");
mock.module(
  "../../domains/chat/api/document-document_layout_integration__comments",
  (): Partial<typeof document_layout_integration__comments> => ({
    ...document_layout_integration__comments,
    fetchComments: async () => [
      {
        id: "comment-1",
        surfaceId: "surface-1",
        conversationId: "conv-1",
        author: "user",
        content: "Please revise this paragraph",
        anchorStart: null,
        anchorEnd: null,
        anchorText: null,
        parentCommentId: null,
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }),
);
mock.module(
  "../../domains/chat/components/tiptap-document-editor",
  (): Partial<typeof Editor> => ({
    TiptapDocumentEditor: ({ content, editable, onContentChange }) => {
      const input = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        if (input.current) {
          input.current.value = content;
        }
      }, [content]);
      return (
        <textarea
          ref={input}
          aria-label="Document body"
          defaultValue={content}
          disabled={!editable}
          onChange={(event) => onContentChange?.(event.target.value)}
        />
      );
    },
  }),
);

// Keep the production layout, route controller, drawer and editor/save hook.
// Unrelated chat content, Chat Info and the Tiptap input boundary are stubbed.
mock.module(
  "../../domains/chat/components/chat-route-content",
  (): Partial<typeof Chat> => ({
    ChatMainPanel: ({
      documentRoute,
      documentEditorRef,
      documentPreparation,
    }) => {
      useDocumentEditorSync();
      const isMobile = useIsMobile();
      const location = useLocation();
      const opened = useViewerStore.use.openedDocumentState();
      const openDocument = useOpenDocumentFromChat();
      const composer = useComposerSubmit({
        assistantId: "assistant-1",
        activeConversationId: "conv-1",
        inputRef: { current: null },
        sendMessage: document_layout_integration__send,
        scrollToLatest: () => {},
        isEditing: false,
        editingMessageId: null,
        cancelEditing: () => {},
        canUndoEdit: false,
        sendDisabled: false,
        typingDisabled: false,
        prepareSend: documentPreparation?.prepareSend,
      });
      return (
        <>
          <div data-testid="url">
            {location.pathname}
            {location.search}
          </div>
          <div data-testid="document-document_layout_integration__load-state">
            {documentRoute.isLoading
              ? "loading"
              : documentRoute.error
                ? "error"
                : "ready"}
          </div>
          <button onClick={() => void openDocument("surface-1")}>
            Open document
          </button>
          <button onClick={() => void openDocument("surface-2")}>
            Open another document
          </button>
          <button onClick={() => void composer.submitMessage()}>
            Send chat
          </button>
          <button
            onClick={async () => {
              if (
                !documentPreparation ||
                (await documentPreparation.prepareVoice())
              ) {
                document_layout_integration__startVoice();
              }
            }}
          >
            Start voice
          </button>
          <button onClick={documentRoute.viewConversation}>
            View document_layout_integration__conversation
          </button>
          {documentPreparation?.error && (
            <Notice tone="error" data-testid="preparation-error">
              {documentPreparation.error}
            </Notice>
          )}
          {isMobile && documentRoute.surfaceId && (
            <DocumentChatContent
              assistantId="assistant-1"
              surfaceId={documentRoute.surfaceId}
              document={opened}
              loading={documentRoute.isLoading}
              error={documentRoute.error}
              editorRef={documentEditorRef}
              onClose={documentRoute.closeDocument}
              onRetry={documentRoute.reloadDocument}
              onSubmitFeedback={() => {}}
            />
          )}
        </>
      );
    },
  }),
);
const { ChatContentLayout } =
  await import("../../domains/chat/components/chat-content-layout");
const { DocumentViewerPage } =
  await import("../../domains/chat/document-document_layout_integration__viewer-page");
const document_layout_integration__viewport = liveViewportAxesStub();
let document_layout_integration__pointerIsCoarse = false;

function document_layout_integration__resizeViewport(mobile: boolean) {
  document_layout_integration__viewport.set({
    narrow: mobile,
    coarsePointer: document_layout_integration__pointerIsCoarse,
  });
}
const document_layout_integration__original: DocumentContent = {
  success: true,
  surfaceId: "surface-1",
  conversationId: "conv-1",
  title: "Notes",
  content: "Original body",
  wordCount: 2,
  createdAt: 1,
  updatedAt: 1,
};
let document_layout_integration__saved: DocumentContent;
let document_layout_integration__sentDocument: DocumentContent | undefined;
const document_layout_integration__send = mock(async (_content: string) => {
  document_layout_integration__sentDocument = {
    ...document_layout_integration__saved,
  };
});
const document_layout_integration__startVoice = mock(() => ({
  ...document_layout_integration__saved,
}));
let document_layout_integration__pendingWrite: Promise<void> | undefined;
let document_layout_integration__finishWrite: () => void;
let document_layout_integration__failWrite: (error: Error) => void;
let document_layout_integration__linked: boolean;
let document_layout_integration__pendingConversationRead:
  | Promise<void>
  | undefined;
const document_layout_integration__conversationLoad = mock(async () => {
  await document_layout_integration__pendingConversationRead;
  return {
    data: { document_layout_integration__conversation: { id: "conv-1" } },
    response: new Response(null, {
      status: document_layout_integration__linked ? 200 : 404,
    }),
  };
});
const document_layout_integration__load = mock(async () => ({
  data: { ...document_layout_integration__saved },
}));
const document_layout_integration__write = mock(
  async ({ body }: { body: { title: string; content: string } }) => {
    await document_layout_integration__pendingWrite;
    document_layout_integration__saved = {
      ...document_layout_integration__saved,
      ...body,
    };
    return { data: { success: true } };
  },
);
const document_layout_integration__selection =
  useResolvedAssistantStore.getState();
const document_layout_integration__conversation =
  useConversationStore.getState();
const document_layout_integration__viewer = useViewerStore.getState();
let document_layout_integration__queryClient: QueryClient;

beforeEach(() => {
  _resetPendingDocumentSavesForTest();
  document_layout_integration__send.mockClear();
  document_layout_integration__sentDocument = undefined;
  document_layout_integration__startVoice.mockClear();
  useComposerStore.setState({
    input: "Revise this paragraph",
    attachments: [],
  });
  document_layout_integration__downloadDocumentPdf.mockClear();
  document_layout_integration__saved = {
    ...document_layout_integration__original,
  };
  document_layout_integration__linked = true;
  document_layout_integration__pendingConversationRead = undefined;
  document_layout_integration__conversationLoad.mockClear();
  document_layout_integration__load.mockReset();
  document_layout_integration__load.mockImplementation(async () => ({
    data: { ...document_layout_integration__saved },
  }));
  document_layout_integration__write.mockClear();
  document_layout_integration__pendingWrite = new Promise((resolve, reject) => {
    document_layout_integration__finishWrite = resolve;
    document_layout_integration__failWrite = reject;
  });
  useSetupLocalAssistant("assistant-1");
  useConversationStore.setState({ activeConversationId: "conv-1" });
  useViewerStore.setState({
    mainView: "chat",
    openedDocumentState: null,
    activeDocumentTarget: null,
  });
  document_layout_integration__queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  spyOn(daemonClient, "get").mockImplementation((async (options: {
    url: string;
  }) => {
    if (options.url.endsWith("/documents/{id}")) {
      return document_layout_integration__load();
    }
    if (options.url.endsWith("/conversations/{id}")) {
      return document_layout_integration__conversationLoad();
    }
    throw new Error(`Unexpected request: ${options.url}`);
  }) as typeof daemonClient.get);
  spyOn(daemonClient, "post").mockImplementation(
    document_layout_integration__write as typeof daemonClient.post,
  );
});
afterEach(async () => {
  await act(async () => {
    document_layout_integration__finishWrite();
    cleanup();
  });
  document_layout_integration__queryClient.clear();
  document_layout_integration__viewport.restore();
  document.body.style.pointerEvents = "";
  mock.restore();
  useResolvedAssistantStore.setState(
    document_layout_integration__selection,
    true,
  );
  useConversationStore.setState(
    document_layout_integration__conversation,
    true,
  );
  useViewerStore.setState(document_layout_integration__viewer, true);
  useComposerStore.setState({ input: "", attachments: [] });
});

function document_layout_integration__renderLayout(
  mobile: boolean,
  urlBacked = true,
) {
  document_layout_integration__pointerIsCoarse = mobile;
  document_layout_integration__resizeViewport(mobile);
  return render(
    <QueryClientProvider client={document_layout_integration__queryClient}>
      <MemoryRouter
        initialEntries={[
          `/assistant/conversations/conv-1${urlBacked ? "?document=surface-1" : ""}`,
        ]}
      >
        <Routes>
          <Route
            path="/assistant/conversations/:conversationId"
            element={<ChatContentLayout {...({} as Chat.ChatMainPanelProps)} />}
          />
          <Route
            path="/assistant/documents/:surfaceId"
            element={<DocumentViewerPage />}
          />
          <Route path="/assistant/library" element={<div>Library</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("document document_layout_integration__viewport handoff", () => {
  for (const urlBacked of [true, false]) {
    test.todo(
      `refreshes a mounted editor after a remote client save (URL-backed: ${urlBacked})`,
      async () => {
        document_layout_integration__renderLayout(false, urlBacked);
        if (!urlBacked) {
          fireEvent.click(
            screen.getByRole("button", { name: "Open document" }),
          );
        }
        const editor = await screen.findByRole("textbox", {
          name: "Document body",
        });
        await act(async () => {
          document_layout_integration__saved = {
            ...document_layout_integration__saved,
            content: "Remote client body",
          };
          publish("sse.event", {
            id: "event-remote-save",
            emittedAt: new Date().toISOString(),
            message: {
              type: "sync_changed",
              tags: ["documents:list"],
              originClientId: "client-other",
            },
          });
        });
        await waitFor(() =>
          expect((editor as HTMLTextAreaElement).value).toBe(
            "Remote client body",
          ),
        );
      },
    );
  }

  test.each([
    { mobile: true, remoteSave: false },
    { mobile: false, remoteSave: false },
    { mobile: true, remoteSave: true },
    { mobile: false, remoteSave: true },
  ])(
    "keeps document updates received during document_layout_integration__conversation resolution: %j",
    async ({ mobile, remoteSave }) => {
      let finishConversation!: () => void;
      document_layout_integration__pendingConversationRead = new Promise(
        (resolve) => {
          finishConversation = resolve;
        },
      );
      const page = document_layout_integration__renderLayout(mobile);
      await waitFor(() =>
        expect(
          document_layout_integration__conversationLoad,
        ).toHaveBeenCalledTimes(1),
      );
      expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
      await act(async () => {
        document_layout_integration__saved = {
          ...document_layout_integration__saved,
          content: "Latest assistant body",
        };
        publish("sse.event", {
          id: "event-update",
          emittedAt: new Date().toISOString(),
          message: remoteSave
            ? {
                type: "sync_changed",
                tags: ["documents:list"],
                originClientId: "client-other",
              }
            : {
                type: "document_editor_update",
                surfaceId: "surface-1",
                conversationId: "conv-1",
                markdown: "Latest assistant body",
                mode: "replace",
              },
        });
        finishConversation();
      });
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((editor as HTMLTextAreaElement).value).toBe(
        "Latest assistant body",
      );
      expect(document_layout_integration__load).toHaveBeenCalledTimes(2);
      fireEvent.change(editor, {
        target: {
          value: `${(editor as HTMLTextAreaElement).value} plus local edit`,
        },
      });
      await act(async () => document_layout_integration__finishWrite());
      page.unmount();
      await waitFor(() =>
        expect(document_layout_integration__saved.content).toBe(
          "Latest assistant body plus local edit",
        ),
      );
    },
  );

  test.each([false, true])(
    "reopening the same desktop document retains its unsaved editor (URL-backed: %s)",
    async (urlBacked) => {
      document_layout_integration__renderLayout(false, urlBacked);
      if (!urlBacked) {
        fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      }
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      fireEvent.change(editor, {
        target: { value: "Unsaved first document body" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      await act(async () => {});
      expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("textbox", { name: "Document body" })).toBe(
        editor,
      );
      expect((editor as HTMLTextAreaElement).value).toBe(
        "Unsaved first document body",
      );
      if (urlBacked) {
        expect(screen.getByTestId("url").textContent).toContain(
          "document=surface-1",
        );
      } else {
        expect(screen.getByTestId("url").textContent).toBe(
          "/assistant/conversations/conv-1",
        );
      }
    },
  );

  test.each(["success", "failure", "cancelled"])(
    "ordinary desktop Chat Info reopening waits for its detached save: %s",
    async (outcome) => {
      const page = document_layout_integration__renderLayout(false, false);
      fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Latest drawer edit" } },
      );
      act(() =>
        useViewerStore.getState().openChatInfo({
          conversationId: "conv-1",
        }),
      );
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Reopen from chat info",
        }),
      );
      await act(async () => {});
      expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
      expect(
        Boolean(screen.queryByRole("textbox", { name: "Document body" })),
      ).toBe(false);
      if (outcome === "cancelled") {
        act(() => useViewerStore.getState().closeDocument());
        await act(async () => document_layout_integration__finishWrite());
        expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
        expect(useViewerStore.getState().openedDocumentState).toBeNull();
        return;
      }
      if (outcome === "failure") {
        await act(async () =>
          document_layout_integration__failWrite(new Error("offline")),
        );
        expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
        expect(useViewerStore.getState().openedDocumentState).toBeNull();
        document_layout_integration__pendingWrite = undefined;
        fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      } else {
        await act(async () => document_layout_integration__finishWrite());
      }
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((editor as HTMLTextAreaElement).value).toBe("Latest drawer edit");
      expect(document_layout_integration__load).toHaveBeenCalledTimes(2);
      fireEvent.change(editor, {
        target: { value: "Latest drawer edit plus more" },
      });
      page.unmount();
      await waitFor(() =>
        expect(document_layout_integration__saved.content).toBe(
          "Latest drawer edit plus more",
        ),
      );
    },
  );

  test("a transcript document replaces the URL-backed desktop document and preserves its pending save", async () => {
    document_layout_integration__renderLayout(false);
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      {
        target: { value: "Latest first document body" },
      },
    );
    document_layout_integration__load.mockImplementationOnce(async () => ({
      data: {
        ...document_layout_integration__original,
        surfaceId: "surface-2",
        title: "Second document",
        content: "Second body",
      },
    }));
    fireEvent.click(
      screen.getByRole("button", { name: "Open another document" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("url").textContent).toBe(
        "/assistant/conversations/conv-1",
      ),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: "Document body",
          }) as HTMLTextAreaElement
        ).value,
      ).toBe("Second body"),
    );
    expect(useViewerStore.getState().openedDocumentState).toMatchObject({
      source: "document",
      surfaceId: "surface-2",
    });
    await waitFor(() =>
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
    );
    await act(async () => document_layout_integration__finishWrite());
    expect(document_layout_integration__saved.content).toBe(
      "Latest first document body",
    );
  });

  test("replacing a desktop document flushes edits without closing the new panel", async () => {
    document_layout_integration__renderLayout(false);
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      { target: { value: "Latest edited body" } },
    );
    act(() =>
      useViewerStore.getState().openChatInfo({
        conversationId: "conv-1",
      }),
    );
    await waitFor(() =>
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
    );
    const close = await screen.findByRole("button", {
      name: "Close chat info",
    });
    expect(screen.getByTestId("url").textContent).toBe(
      "/assistant/conversations/conv-1",
    );
    expect(useViewerStore.getState().mainView).toBe("chat-info");
    expect(
      Boolean(screen.queryByRole("textbox", { name: "Document body" })),
    ).toBe(false);
    await act(async () => document_layout_integration__finishWrite());
    expect(document_layout_integration__saved.content).toBe(
      "Latest edited body",
    );
    fireEvent.click(close);
    expect(useViewerStore.getState().mainView).toBe("chat");
    expect(screen.getByTestId("url").textContent).toBe(
      "/assistant/conversations/conv-1",
    );
    expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
    expect(
      Boolean(screen.queryByRole("textbox", { name: "Document body" })),
    ).toBe(false);
  });

  test.each([
    { mobile: true, urlBacked: true, stage: "debouncing" },
    { mobile: true, urlBacked: true, stage: "in flight" },
    { mobile: false, urlBacked: true, stage: "debouncing" },
    { mobile: false, urlBacked: false, stage: "debouncing" },
    { mobile: false, urlBacked: false, stage: "in flight" },
  ])(
    "preserves edits when leaving mobile=$mobile, URL-backed=$urlBacked, save=$stage",
    async ({ mobile, urlBacked, stage }) => {
      const page = document_layout_integration__renderLayout(mobile, urlBacked);
      if (!urlBacked) {
        fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      }
      const oldEditor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      fireEvent.change(oldEditor, { target: { value: "Latest local body" } });
      if (stage === "in flight") {
        await waitFor(
          () =>
            expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
          {
            timeout: 2000,
          },
        );
      }
      const loads = document_layout_integration__load.mock.calls.length;
      act(() => document_layout_integration__resizeViewport(!mobile));
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      await act(async () => {});
      expect(
        Boolean(screen.queryByRole("textbox", { name: "Document body" })),
      ).toBe(false);
      expect(document_layout_integration__load).toHaveBeenCalledTimes(loads);
      await act(async () => document_layout_integration__finishWrite());
      const nextEditor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((nextEditor as HTMLTextAreaElement).value).toBe(
        "Latest local body",
      );
      expect(
        document_layout_integration__load.mock.calls.length,
      ).toBeGreaterThan(loads);
      expect(
        screen.getAllByRole("textbox", { name: "Document body" }),
      ).toHaveLength(1);
      fireEvent.change(nextEditor, {
        target: {
          value: `${(nextEditor as HTMLTextAreaElement).value} with another edit`,
        },
      });
      page.unmount();
      await waitFor(() =>
        expect(document_layout_integration__saved.content).toBe(
          "Latest local body with another edit",
        ),
      );
      expect(document_layout_integration__write).toHaveBeenCalledTimes(2);
    },
  );

  test("closing the incoming desktop editor cancels the handoff read", async () => {
    document_layout_integration__renderLayout(true);
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      { target: { value: "Latest local body" } },
    );
    act(() => document_layout_integration__resizeViewport(false));
    await waitFor(() =>
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close document" }));
    await act(async () => document_layout_integration__finishWrite());
    expect(screen.getByTestId("url").textContent).toBe(
      "/assistant/conversations/conv-1",
    );
    expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
    expect(
      Boolean(screen.queryByRole("textbox", { name: "Document body" })),
    ).toBe(false);
  });

  test.each([
    { mobile: true, stage: "debouncing" },
    { mobile: true, stage: "in flight" },
    { mobile: false, stage: "debouncing" },
    { mobile: false, stage: "in flight" },
  ])(
    "retry retains edits after a failed handoff from mobile=$mobile, save=$stage",
    async ({ mobile, stage }) => {
      document_layout_integration__renderLayout(mobile);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Unsaved local body" } },
      );
      if (stage === "in flight") {
        await waitFor(
          () =>
            expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
          {
            timeout: 2000,
          },
        );
      }
      act(() => document_layout_integration__resizeViewport(!mobile));
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      await act(async () =>
        document_layout_integration__failWrite(new Error("offline")),
      );
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(
        Boolean(screen.queryByRole("textbox", { name: "Document body" })),
      ).toBe(false);
      expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(2),
      );
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(document_layout_integration__load).toHaveBeenCalledTimes(1);
      document_layout_integration__pendingWrite = undefined;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      const input = await screen.findByRole("textbox", {
        name: "Document body",
      });
      expect((input as HTMLTextAreaElement).value).toBe("Unsaved local body");
      expect(document_layout_integration__saved.content).toBe(
        "Unsaved local body",
      );
      expect(document_layout_integration__write).toHaveBeenCalledTimes(3);
    },
  );

  test("a desktop document with a deleted link reaches explicit mobile recovery", async () => {
    document_layout_integration__renderLayout(false, false);
    fireEvent.click(screen.getByRole("button", { name: "Open document" }));
    await screen.findByRole("textbox", { name: "Document body" });
    document_layout_integration__linked = false;
    act(() => document_layout_integration__resizeViewport(true));
    expect(
      await screen.findByRole("button", {
        name: "Start a document_layout_integration__linked document_layout_integration__conversation",
      }),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("textbox", {
          name: "Document body",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Original body");
    expect(document_layout_integration__write).not.toHaveBeenCalled();
  });
});

async function openFeedback() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Comments/ }));
  return screen.findByRole("button", { name: /Submit feedback/i });
}

async function renameDocument(title: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Document options" }));
  await user.click(await screen.findByText("Rename"));
  const name = await screen.findByLabelText("Name");
  await user.clear(name);
  await user.type(name, title);
  await user.click(screen.getByRole("button", { name: "Save" }));
}

async function exportDocument() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Document options" }));
  await user.click(await screen.findByText("Export"));
}

describe("document session chat handoff", () => {
  test.each([
    { action: "document_layout_integration__send", rename: false },
    { action: "voice", rename: false },
    { action: "document_layout_integration__send", rename: true },
    { action: "voice", rename: true },
  ])(
    "a transcript presentation blocks handoff until its desktop breakpoint reload completes: %j",
    async ({ action, rename }) => {
      document_layout_integration__renderLayout(true);
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      if (rename) {
        await renameDocument("Breakpoint title");
      } else {
        fireEvent.change(editor, { target: { value: "Breakpoint body" } });
      }
      fireEvent.click(
        screen.getByRole("button", {
          name: "View document_layout_integration__conversation",
        }),
      );
      let finishRead!: () => void;
      document_layout_integration__load.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = () =>
              resolve({ data: { ...document_layout_integration__saved } });
          }),
      );
      act(() => document_layout_integration__resizeViewport(false));
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      expect(useViewerStore.getState().mainView).toBe("document");
      expect(
        screen.getByTestId("document-document_layout_integration__load-state")
          .textContent,
      ).toBe("loading");
      const handoff = () =>
        fireEvent.click(
          screen.getByRole("button", {
            name:
              action === "document_layout_integration__send"
                ? "Send chat"
                : "Start voice",
          }),
        );
      await act(async () => handoff());
      expect(document_layout_integration__send).not.toHaveBeenCalled();
      expect(document_layout_integration__startVoice).not.toHaveBeenCalled();
      expect(useComposerStore.getState().input).toBe("Revise this paragraph");
      await act(async () => document_layout_integration__finishWrite());
      await waitFor(() =>
        expect(document_layout_integration__load).toHaveBeenCalledTimes(2),
      );
      await act(async () => handoff());
      expect(document_layout_integration__send).not.toHaveBeenCalled();
      expect(document_layout_integration__startVoice).not.toHaveBeenCalled();
      await act(async () => finishRead());
      await waitFor(() =>
        expect(
          screen.getByTestId("document-document_layout_integration__load-state")
            .textContent,
        ).toBe("ready"),
      );
      expect(useViewerStore.getState().mainView).toBe("chat");
      await act(async () => handoff());
      if (action === "document_layout_integration__send") {
        await waitFor(() =>
          expect(document_layout_integration__send).toHaveBeenCalledTimes(1),
        );
        expect(document_layout_integration__sentDocument).toMatchObject({
          title: rename ? "Breakpoint title" : "Notes",
          content: rename ? "Original body" : "Breakpoint body",
        });
      } else {
        await waitFor(() =>
          expect(document_layout_integration__startVoice).toHaveBeenCalledTimes(
            1,
          ),
        );
        expect(
          document_layout_integration__startVoice.mock.results[0]!.value,
        ).toMatchObject({
          title: rename ? "Breakpoint title" : "Notes",
          content: rename ? "Original body" : "Breakpoint body",
        });
      }
    },
  );

  test.each(["save", "read"])(
    "a failed transcript breakpoint %s keeps handoff blocked and offers retry",
    async (failure) => {
      document_layout_integration__renderLayout(true);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Retained breakpoint body" } },
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "View document_layout_integration__conversation",
        }),
      );
      if (failure === "read") {
        document_layout_integration__load.mockRejectedValueOnce(
          new Error("offline"),
        );
      }
      act(() => document_layout_integration__resizeViewport(false));
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      await act(async () => {
        if (failure === "save") {
          document_layout_integration__failWrite(new Error("offline"));
        } else {
          document_layout_integration__finishWrite();
        }
      });
      await waitFor(() =>
        expect(
          screen.getByTestId("document-document_layout_integration__load-state")
            .textContent,
        ).toBe("error"),
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send chat" }));
        fireEvent.click(screen.getByRole("button", { name: "Start voice" }));
      });
      expect(document_layout_integration__send).not.toHaveBeenCalled();
      expect(document_layout_integration__startVoice).not.toHaveBeenCalled();
      expect(useComposerStore.getState().input).toBe("Revise this paragraph");
      expect(await screen.findByRole("alert")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Close document" }),
      ).toBeTruthy();
      document_layout_integration__pendingWrite = Promise.resolve();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(
          screen.getByTestId("document-document_layout_integration__load-state")
            .textContent,
        ).toBe("ready"),
      );
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Send chat" })),
      );
      await waitFor(() =>
        expect(document_layout_integration__send).toHaveBeenCalledTimes(1),
      );
      expect(document_layout_integration__sentDocument?.content).toBe(
        "Retained breakpoint body",
      );
    },
  );

  test.each([
    {
      mobile: false,
      rename: false,
      action: "document_layout_integration__send",
    },
    {
      mobile: false,
      rename: true,
      action: "document_layout_integration__send",
    },
    { mobile: false, rename: false, action: "voice" },
    { mobile: false, rename: true, action: "voice" },
    {
      mobile: true,
      rename: false,
      action: "document_layout_integration__send",
    },
    { mobile: true, rename: false, action: "voice" },
  ])(
    "flushes the mounted editor before handoff: %j",
    async ({ mobile, rename, action }) => {
      document_layout_integration__renderLayout(mobile);
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      if (rename) {
        await renameDocument("Latest handoff title");
      } else {
        fireEvent.change(editor, { target: { value: "Latest handoff body" } });
      }
      fireEvent.click(
        screen.getByRole("button", {
          name:
            action === "document_layout_integration__send"
              ? "Send chat"
              : "Start voice",
        }),
      );
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      expect(document_layout_integration__send).not.toHaveBeenCalled();
      expect(document_layout_integration__startVoice).not.toHaveBeenCalled();
      expect(useComposerStore.getState().input).toBe("Revise this paragraph");
      await act(async () => document_layout_integration__finishWrite());
      if (action === "document_layout_integration__send") {
        await waitFor(() =>
          expect(document_layout_integration__send).toHaveBeenCalledTimes(1),
        );
        expect(document_layout_integration__sentDocument).toMatchObject({
          title: rename ? "Latest handoff title" : "Notes",
          content: rename ? "Original body" : "Latest handoff body",
        });
      } else {
        await waitFor(() =>
          expect(document_layout_integration__startVoice).toHaveBeenCalledTimes(
            1,
          ),
        );
        expect(
          document_layout_integration__startVoice.mock.results[0]!.value,
        ).toMatchObject({
          title: rename ? "Latest handoff title" : "Notes",
          content: rename ? "Original body" : "Latest handoff body",
        });
      }
    },
  );

  test.each([
    { action: "document_layout_integration__send", outcome: "failed" },
    { action: "voice", outcome: "failed" },
    { action: "document_layout_integration__send", outcome: "closed" },
    { action: "voice", outcome: "closed" },
    {
      action: "document_layout_integration__send",
      outcome: "switched assistant",
    },
    { action: "voice", outcome: "switched assistant" },
  ])(
    "cancels desktop handoff without clearing the draft: %j",
    async ({ action, outcome }) => {
      document_layout_integration__renderLayout(false);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Unsaved body" } },
      );
      fireEvent.click(
        screen.getByRole("button", {
          name:
            action === "document_layout_integration__send"
              ? "Send chat"
              : "Start voice",
        }),
      );
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      await act(async () => {
        if (outcome === "failed") {
          document_layout_integration__failWrite(new Error("offline"));
        } else {
          if (outcome === "closed") {
            useViewerStore.getState().closeDocument();
          } else {
            useResolvedAssistantStore.setState({ assistantId: "assistant-2" });
          }
          document_layout_integration__finishWrite();
        }
      });
      if (outcome === "failed") {
        // The error status is set the moment the document_layout_integration__write fails (probed:
        // isCurrent=true, status flips synchronously) — under a saturated
        // CI shard the re-render misses the 1s default, so use a real
        // budget. Every other findBy in this file stays at the default:
        // negative-assertion tests rely on fast misses.
        await screen.findByTestId("preparation-error", {}, { timeout: 10_000 });
      }
      expect(document_layout_integration__send).not.toHaveBeenCalled();
      expect(document_layout_integration__startVoice).not.toHaveBeenCalled();
      expect(useComposerStore.getState().input).toBe("Revise this paragraph");
    },
  );

  test("ordinary desktop drawers do not attach document preparation to chat", async () => {
    document_layout_integration__renderLayout(false, false);
    fireEvent.click(screen.getByRole("button", { name: "Open document" }));
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      { target: { value: "Drawer edit" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send chat" }));
    await waitFor(() =>
      expect(document_layout_integration__send).toHaveBeenCalledTimes(1),
    );
    expect(document_layout_integration__write).not.toHaveBeenCalled();
  });

  test("a desktop transcript without a mounted editor can document_layout_integration__send normally", async () => {
    document_layout_integration__renderLayout(false);
    await screen.findByRole("textbox", { name: "Document body" });
    fireEvent.click(
      screen.getByRole("button", {
        name: "View document_layout_integration__conversation",
      }),
    );
    await waitFor(() =>
      expect(
        Boolean(screen.queryByRole("textbox", { name: "Document body" })),
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send chat" }));
    await waitFor(() =>
      expect(document_layout_integration__send).toHaveBeenCalledTimes(1),
    );
  });
});

describe("document PDF export saves", () => {
  test.each([
    { mobile: true, rename: false, inFlight: false },
    { mobile: false, rename: false, inFlight: true },
    { mobile: true, rename: true, inFlight: false },
  ])(
    "export waits for edits: mobile=$mobile, rename=$rename, inFlight=$inFlight",
    async ({ mobile, rename, inFlight }) => {
      document_layout_integration__renderLayout(mobile);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Latest export body" } },
      );
      if (rename) {
        await renameDocument("Latest export title");
      }
      if (inFlight) {
        await waitFor(
          () =>
            expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
          {
            timeout: 2000,
          },
        );
      }
      await exportDocument();
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      expect(
        document_layout_integration__downloadDocumentPdf,
      ).not.toHaveBeenCalled();
      await act(async () => document_layout_integration__finishWrite());
      await waitFor(() =>
        expect(
          document_layout_integration__downloadDocumentPdf,
        ).toHaveBeenCalledWith(
          "assistant-1",
          "surface-1",
          rename ? "Latest export title" : "Notes",
        ),
      );
      expect(document_layout_integration__saved.content).toBe(
        "Latest export body",
      );
    },
  );

  test.each(["save failure", "close", "assistant switch"])(
    "export is cancelled on %s during the save",
    async (action) => {
      document_layout_integration__renderLayout(true);
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Document body" }),
        { target: { value: "Latest export body" } },
      );
      await exportDocument();
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      if (action === "save failure") {
        await act(async () =>
          document_layout_integration__failWrite(new Error("offline")),
        );
      } else {
        if (action === "close") {
          fireEvent.click(
            screen.getByRole("button", { name: "Close document" }),
          );
        } else {
          act(() =>
            useResolvedAssistantStore.getState().setAssistantId("assistant-2"),
          );
        }
        await act(async () => document_layout_integration__finishWrite());
      }
      expect(
        document_layout_integration__downloadDocumentPdf,
      ).not.toHaveBeenCalled();
    },
  );
});

describe("desktop document feedback", () => {
  test.each([
    { urlBacked: true, rename: false, linkedConversation: "conv-1" },
    { urlBacked: true, rename: true, linkedConversation: "conv-1" },
    { urlBacked: false, rename: false, linkedConversation: "conv-1" },
    { urlBacked: false, rename: true, linkedConversation: "conv-1" },
    {
      urlBacked: false,
      rename: false,
      linkedConversation: "conv-document_layout_integration__linked",
    },
  ])(
    "flushes before feedback: URL-backed=$urlBacked, rename=$rename, document_layout_integration__linked=$linkedConversation",
    async ({ urlBacked, rename, linkedConversation }) => {
      document_layout_integration__saved.conversationId = linkedConversation;
      document_layout_integration__renderLayout(false, urlBacked);
      if (!urlBacked) {
        fireEvent.click(screen.getByRole("button", { name: "Open document" }));
      }
      const editor = await screen.findByRole("textbox", {
        name: "Document body",
      });
      fireEvent.change(editor, { target: { value: "Latest local body" } });
      if (rename) {
        await renameDocument("Latest title");
      }
      const feedback = await openFeedback();
      const previousUrl = screen.getByTestId("url").textContent;
      fireEvent.click(feedback);
      fireEvent.click(feedback);
      await waitFor(() =>
        expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
      );
      expect(screen.getByTestId("url").textContent).toBe(previousUrl);
      expect((editor as HTMLTextAreaElement).disabled).toBe(true);
      await act(async () => document_layout_integration__finishWrite());
      await waitFor(() =>
        expect(screen.getByTestId("url").textContent).toContain("prompt="),
      );
      const destination = new URL(
        screen.getByTestId("url").textContent!,
        "https://example.com",
      );
      expect(destination.pathname).toBe(
        `/assistant/conversations/${linkedConversation}`,
      );
      expect(destination.searchParams.get("prompt")).toContain(
        rename ? "Latest title" : "Notes",
      );
      expect(document_layout_integration__saved.content).toBe(
        "Latest local body",
      );
      expect(document_layout_integration__saved.title).toBe(
        rename ? "Latest title" : "Notes",
      );
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1);
    },
  );

  test("failed feedback preparation keeps the editable draft and can retry", async () => {
    document_layout_integration__renderLayout(false);
    const editor = await screen.findByRole("textbox", {
      name: "Document body",
    });
    fireEvent.change(editor, { target: { value: "Keep local body" } });
    fireEvent.click(await openFeedback());
    await waitFor(() =>
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
    );
    await act(async () =>
      document_layout_integration__failWrite(new Error("offline")),
    );
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Document body" })).toBe(editor);
    expect((editor as HTMLTextAreaElement).value).toBe("Keep local body");
    expect((editor as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByTestId("url").textContent).not.toContain("prompt=");
    document_layout_integration__pendingWrite = Promise.resolve();
    fireEvent.click(screen.getByRole("button", { name: /Submit feedback/i }));
    await waitFor(() =>
      expect(screen.getByTestId("url").textContent).toContain("prompt="),
    );
    expect(document_layout_integration__saved.content).toBe("Keep local body");
    expect(document_layout_integration__write).toHaveBeenCalledTimes(2);
  });

  test.each([
    "close",
    "assistant switch",
    "document_layout_integration__conversation switch",
  ])("%s cancels feedback while the save is pending", async (action) => {
    document_layout_integration__renderLayout(false);
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Document body" }),
      {
        target: { value: "Latest local body" },
      },
    );
    fireEvent.click(await openFeedback());
    await waitFor(() =>
      expect(document_layout_integration__write).toHaveBeenCalledTimes(1),
    );
    if (action === "close") {
      fireEvent.click(screen.getByRole("button", { name: "Close document" }));
    } else if (action === "assistant switch") {
      act(() =>
        useResolvedAssistantStore.getState().setAssistantId("assistant-2"),
      );
    } else {
      act(() =>
        useConversationStore.setState({ activeConversationId: "conv-2" }),
      );
    }
    await act(async () => document_layout_integration__finishWrite());
    expect(screen.getByTestId("url").textContent).not.toContain("prompt=");
    expect(document_layout_integration__saved.content).toBe(
      "Latest local body",
    );
  });
});
