/**
 * Tests for the document viewer's writes: where a pending edit goes when the
 * container is taken down, and what a rename sends along with the new title.
 *
 * The editor and the comment panel are stubbed. What this covers is the
 * container's own job (debounce, flush, cache invalidation), not Tiptap's.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { createRef, type ReactNode } from "react";
import { documentsGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { client as daemonClient } from "@/generated/daemon/client.gen";
import type { DocumentsGetResponse } from "@/generated/daemon/types.gen";
import type {
  DocumentViewerContainerHandle,
  DocumentViewerContainerProps,
} from "./document-viewer-container";

/** What reached the assistant, in order: autosaves and history requests. */
let requests: string[] = [];

const saveDocumentContent = mock(async (_target: unknown, markdown: string) => {
  requests.push(`save ${markdown}`);
  return { success: true } as unknown;
});
const documentSave = await import("@/domains/chat/api/document-save");
mock.module("@/domains/chat/api/document-save", () => ({
  ...documentSave,
  saveDocumentContent,
}));

const fetchComments = mock(async (): Promise<unknown[]> => []);
const documentComments = await import("@/domains/chat/api/document-comments");
mock.module("@/domains/chat/api/document-comments", () => ({
  ...documentComments,
  fetchComments,
  createComment: mock(async () => ({})),
}));

mock.module("./document-comment-panel", () => ({
  DocumentCommentPanel: () => <div data-testid="comment-panel" />,
}));

// The editor is a lazy chunk. The stub gives the test a way to emit the update
// the real editor emits on a keystroke.
mock.module("./tiptap-document-editor", () => ({
  TiptapDocumentEditor: ({
    content,
    onContentChange,
    editable,
  }: {
    content: string;
    onContentChange: (markdown: string) => void;
    editable: boolean;
  }) => (
    <>
      <button
        type="button"
        disabled={!editable}
        onClick={() => onContentChange("edited body")}
      >
        type
      </button>
      <output aria-label="editor body">{content}</output>
    </>
  ),
}));

const { DocumentViewerContainer } =
  await import("@/domains/chat/components/document-viewer-container");

interface RenderResult {
  unmount: () => void;
  rerender: (props: Partial<DocumentViewerContainerProps>) => void;
  queryClient: QueryClient;
}

function renderViewer(
  props: Partial<DocumentViewerContainerProps> = {},
): RenderResult {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const viewer = (overrides: Partial<DocumentViewerContainerProps>) => (
    <DocumentViewerContainer
      source="document"
      assistantId="asst-1"
      documentName="notes.md"
      content="# Notes"
      onClose={() => {}}
      surfaceId="surf-1"
      conversationId="conv-1"
      {...props}
      {...overrides}
    />
  );
  const { unmount, rerender } = render(viewer({}), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  return {
    unmount,
    rerender: (overrides) => rerender(viewer(overrides)),
    queryClient,
  };
}

/** Emit one editor update and wait for the editor stub to have mounted. */
async function typeIntoEditor(): Promise<void> {
  const editor = await waitFor(() =>
    screen.getByRole("button", { name: "type" }),
  );
  fireEvent.click(editor);
}

// The version history talks to the assistant through the daemon client.
let revisions = [
  {
    revision: 3,
    author: "assistant",
    createdAt: Date.now() - 60_000,
    wordCount: 3,
    title: "Draft notes",
  },
  {
    revision: 1,
    author: "user",
    createdAt: Date.now() - 3_600_000,
    wordCount: 1,
    title: "notes.md",
  },
];
let restoreStatus = 200;
const realFetch = daemonClient.getConfig().fetch;
daemonClient.setConfig({
  fetch: Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new Request(input, init).url;
      const restore = /\/revisions\/(\d+)\/restore$/.exec(url);
      if (restore) {
        requests.push(`restore ${restore[1]}`);
        if (restoreStatus !== 200) {
          return Response.json({}, { status: restoreStatus });
        }
        return Response.json({
          success: true,
          surfaceId: "surf-1",
          revision: 5,
          title: "Draft notes",
          content: "# Draft\nold words",
        });
      }
      const one = /\/revisions\/(\d+)$/.exec(url);
      if (one) {
        return Response.json({
          ...revisions[0],
          revision: Number(one[1]),
          content: "# Draft\nold words",
        });
      }
      requests.push("list");
      return Response.json({ revisions });
    },
    { preconnect: () => undefined },
  ),
});
afterAll(() => {
  daemonClient.setConfig({ fetch: realFetch });
});

beforeEach(() => {
  requests = [];
  restoreStatus = 200;
});

afterEach(() => {
  cleanup();
  saveDocumentContent.mockClear();
  // Radix locks body pointer events while a menu is open; a test that leaves
  // one open must not disable pointers for the next one.
  document.body.style.pointerEvents = "";
});

/** Walk the overflow menu into the rename dialog and submit `name`. */
async function renameTo(name: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Document options" }));
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

  const input = await screen.findByLabelText("Name");
  await user.clear(input);
  await user.type(input, name);
  await user.click(screen.getByRole("button", { name: "Save" }));
}

describe("DocumentViewerContainer conversation action", () => {
  test("uses a header icon without closing the document", async () => {
    const onViewConversation = mock(() => {});
    const onClose = mock(() => {});
    renderViewer({ onViewConversation, onClose });
    const button = screen.getByRole("button", { name: "View conversation" });
    expect(button.closest("header")).not.toBeNull();
    expect(button.textContent).toBe("");
    await userEvent.setup().click(button);
    expect(onViewConversation).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  test("omits the action for viewers without a conversation switch", () => {
    renderViewer();
    expect(
      screen.queryByRole("button", { name: "View conversation" }),
    ).toBeNull();
  });
});

describe("DocumentViewerContainer comments", () => {
  afterEach(() => {
    fetchComments.mockImplementation(async () => []);
  });

  test("a header button toggles the comment panel", async () => {
    renderViewer();
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Comments" });
    expect(button.closest("header")).not.toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("comment-panel")).toBeNull();

    await user.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("comment-panel")).toBeTruthy();

    await user.click(button);
    expect(screen.queryByTestId("comment-panel")).toBeNull();
  });

  test("shows how many top-level comments are open", async () => {
    fetchComments.mockImplementation(async () => [
      { id: "c1", parentCommentId: null, status: "open" },
      { id: "c2", parentCommentId: null, status: "open" },
      { id: "c3", parentCommentId: "c1", status: "open" },
      { id: "c4", parentCommentId: null, status: "resolved" },
    ]);
    renderViewer();
    const button = await screen.findByRole("button", {
      name: "Comments, 2 open",
    });
    expect(button.textContent).toBe("2");
  });

  test("the overflow menu has no comments item", async () => {
    renderViewer();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Document options" }));
    await screen.findByRole("menuitem", { name: "Rename" });
    expect(screen.queryByRole("menuitem", { name: /comments/i })).toBeNull();
  });
});

describe("DocumentViewerContainer autosave", () => {
  test("an edit still pending when the container goes away is flushed", async () => {
    const { unmount } = renderViewer();
    await typeIntoEditor();

    // Well inside the debounce window: the timer has not fired.
    expect(saveDocumentContent).not.toHaveBeenCalled();

    unmount();

    await waitFor(() => expect(saveDocumentContent).toHaveBeenCalledTimes(1));
    expect(saveDocumentContent.mock.calls[0]![0]).toEqual({
      source: "document",
      assistantId: "asst-1",
      surfaceId: "surf-1",
      conversationId: "conv-1",
      title: "notes.md",
    });
    expect(saveDocumentContent.mock.calls[0]![1]).toBe("edited body");
  });

  test("the flushed save is not written a second time by the dead timer", async () => {
    const { unmount } = renderViewer();
    await typeIntoEditor();
    unmount();

    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(saveDocumentContent).toHaveBeenCalledTimes(1);
  });

  test("nothing is written when no edit is pending", () => {
    const { unmount } = renderViewer();
    unmount();

    expect(saveDocumentContent).not.toHaveBeenCalled();
  });
});

describe("DocumentViewerContainer rename", () => {
  test.each(["close", "assistant switch"])(
    "a rename finishing after %s refreshes both original document lists",
    async (change) => {
      let finishSave!: () => void;
      saveDocumentContent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSave = () => resolve({ success: true });
          }),
      );
      const { unmount, rerender, queryClient } = renderViewer();
      const original: DocumentsGetResponse = {
        documents: [
          {
            surfaceId: "surf-1",
            conversationId: "conv-1",
            title: "notes.md",
            wordCount: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      };
      const updated: DocumentsGetResponse = {
        documents: [{ ...original.documents[0]!, title: "meeting notes" }],
      };
      const keys = [
        documentsGetQueryKey({
          path: { assistant_id: "asst-1" },
          query: { conversationId: "conv-1" },
        }),
        documentsGetQueryKey({ path: { assistant_id: "asst-1" } }),
      ];
      const otherKey = documentsGetQueryKey({
        path: { assistant_id: "asst-2" },
      });
      queryClient.setQueryData(otherKey, original);
      const refetch = mock(async () => updated);
      const observers = keys.map((queryKey) => {
        queryClient.setQueryData(queryKey, original);
        return new QueryObserver(queryClient, {
          queryKey,
          queryFn: refetch,
          staleTime: Infinity,
        });
      });
      const unsubscribe = observers.map((observer) =>
        observer.subscribe(() => {}),
      );
      try {
        await renameTo("meeting notes");
        await waitFor(() =>
          expect(saveDocumentContent).toHaveBeenCalledTimes(1),
        );
        if (change === "close") {
          unmount();
        } else {
          rerender({ assistantId: "asst-2" });
        }
        expect(refetch).not.toHaveBeenCalled();
        await act(async () => finishSave());
        await waitFor(() => {
          for (const observer of observers) {
            expect(observer.getCurrentResult().data).toEqual(updated);
          }
        });
        expect(
          queryClient.getQueryData<DocumentsGetResponse>(otherKey),
        ).toEqual(original);
        expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
      } finally {
        for (const dispose of unsubscribe) {
          dispose();
        }
        queryClient.clear();
      }
    },
  );

  test("the rename writes the new title with the body the editor holds", async () => {
    const onRenamed = mock((_documentName: string) => {});
    renderViewer({ onRenamed });
    await typeIntoEditor();

    await renameTo("meeting notes");

    // The caller takes the name straight away, the way a conversation rename
    // does, rather than after the round trip.
    expect(onRenamed).toHaveBeenCalledTimes(1);
    expect(onRenamed.mock.calls[0]![0]).toBe("meeting notes");

    await waitFor(() => expect(saveDocumentContent).toHaveBeenCalledTimes(1));
    expect(saveDocumentContent.mock.calls[0]![0]).toEqual({
      source: "document",
      assistantId: "asst-1",
      surfaceId: "surf-1",
      conversationId: "conv-1",
      title: "meeting notes",
    });
    // The edit was still inside the debounce window: the rename carries it
    // instead of leaving it to a save that would restore the old title.
    expect(saveDocumentContent.mock.calls[0]![1]).toBe("edited body");
  });

  test("the folded-in edit is not written a second time by the dead timer", async () => {
    renderViewer();
    await typeIntoEditor();
    await renameTo("meeting notes");

    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(saveDocumentContent).toHaveBeenCalledTimes(1);
  });

  test("the name it already has is not a rename, and writes nothing", async () => {
    const onRenamed = mock((_documentName: string) => {});
    renderViewer({ onRenamed });

    await renameTo("notes.md");

    expect(onRenamed).not.toHaveBeenCalled();
    expect(saveDocumentContent).not.toHaveBeenCalled();
  });
});

describe("DocumentViewerContainer preparation", () => {
  test("the preparation handle disables editing and rename affordances", async () => {
    const handleRef = createRef<DocumentViewerContainerHandle>();
    renderViewer({ handleRef });
    await typeIntoEditor();
    let lease!: ReturnType<
      DocumentViewerContainerHandle["beginSendPreparation"]
    >;
    act(() => {
      lease = handleRef.current!.beginSendPreparation();
    });
    expect(
      (screen.getByRole("button", { name: "type" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Document options",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () => {
      expect(await lease.flush()).toEqual({
        title: "notes.md",
        content: "edited body",
      });
      lease.release();
    });
    expect(
      (screen.getByRole("button", { name: "type" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("the same surface under another assistant invalidates the old preparation", async () => {
    const handleRef = createRef<DocumentViewerContainerHandle>();
    const { rerender } = renderViewer({ handleRef });
    await typeIntoEditor();
    const oldHandle = handleRef.current!;
    let lease!: ReturnType<
      DocumentViewerContainerHandle["beginSendPreparation"]
    >;
    act(() => {
      lease = oldHandle.beginSendPreparation();
    });
    rerender({ assistantId: "asst-2", content: "Another assistant's notes" });
    expect(lease.isCurrent()).toBe(false);
    await expect(lease.flush()).rejects.toThrow("no longer active");
    await waitFor(() => expect(saveDocumentContent).toHaveBeenCalledTimes(1));
    expect(saveDocumentContent.mock.calls[0]![0]).toMatchObject({
      assistantId: "asst-1",
    });
    await act(async () => {
      expect(await handleRef.current!.flushPendingSave()).toEqual({
        title: "notes.md",
        content: "Another assistant's notes",
      });
    });
    expect(handleRef.current).not.toBe(oldHandle);
  });
});

describe("DocumentViewerContainer version history", () => {
  async function openHistory(): Promise<void> {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Document options" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Version history" }),
    );
  }

  test("the overflow menu opens the saved versions, newest first", async () => {
    renderViewer();
    await openHistory();

    expect(
      await screen.findByText("Before an assistant edit · 3 words"),
    ).toBeTruthy();
    const rows = screen.getAllByText(/^Before /);
    expect(rows.map((row) => row.textContent)).toEqual([
      "Before an assistant edit · 3 words",
      "Before your edit · 1 word",
    ]);
  });

  test("history and comments take turns beside the editor", async () => {
    renderViewer();
    await openHistory();
    await screen.findByText("Version history");

    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    expect(screen.getAllByTestId("comment-panel").length).toBe(1);
    expect(screen.queryAllByText("Version history").length).toBe(0);
  });

  test("a document with no earlier versions says so", async () => {
    const saved = revisions;
    revisions = [];
    try {
      renderViewer();
      await openHistory();
      expect(await screen.findByText(/No earlier versions yet/)).toBeTruthy();
    } finally {
      revisions = saved;
    }
  });

  test("restoring saves the pending edit first, then loads the version into the editor", async () => {
    renderViewer();
    await typeIntoEditor();
    await openHistory();
    fireEvent.click(
      await screen.findByText("Before an assistant edit · 3 words"),
    );

    expect(await screen.findByText("Changes since this version")).toBeTruthy();
    const restore = screen.getByRole("button", {
      name: "Restore this version",
    });
    await waitFor(() => expect(restore.hasAttribute("disabled")).toBe(false));
    fireEvent.click(restore);

    await waitFor(() =>
      expect(screen.getByLabelText("editor body").textContent).toBe(
        "# Draft\nold words",
      ),
    );
    expect(requests.filter((r) => r !== "list")).toEqual([
      "save edited body",
      "restore 3",
    ]);
    expect(screen.getByText("Draft notes")).toBeTruthy();
    // Back on the list, which is fetched again to show the version it saved.
    await waitFor(() =>
      expect(requests.filter((r) => r === "list").length).toBe(2),
    );
  });

  test("a refused restore leaves the document and the preview as they were", async () => {
    restoreStatus = 500;
    renderViewer();
    await openHistory();
    fireEvent.click(await screen.findByText("Before your edit · 1 word"));
    const restore = await screen.findByRole("button", {
      name: "Restore this version",
    });
    await waitFor(() => expect(restore.hasAttribute("disabled")).toBe(false));
    fireEvent.click(restore);

    await waitFor(() => expect(requests).toContain("restore 1"));
    await waitFor(() => expect(restore.hasAttribute("disabled")).toBe(false));
    expect(screen.getByLabelText("editor body").textContent).toBe("# Notes");
    expect(screen.getByText("notes.md")).toBeTruthy();
  });
});
