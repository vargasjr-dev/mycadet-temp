/**
 * Cold-boot landing: with nothing selected, the loader resumes the
 * last-viewed conversation if the server still has it as a foreground row,
 * else lands on the newest foreground conversation, and it decides that
 * from two single-row reads while the drained conversation list is still
 * pending. The list query is stubbed permanently pending here so a landing
 * that waited on it would never happen and every test would time out.
 *
 * The newest-row read asks the daemon to filter to foreground rows itself.
 * The tests under "an assistant that predates foregroundOnly" flip the stub
 * to ignore the parameter, which is what an older assistant does, and cover
 * the paged search the loader falls back to when the answer proves that.
 *
 * The last blocks cover what the loader does to the URL once it holds a key:
 * a URL that already names the resolved key is left alone, segments and all,
 * so the app viewer sub-route survives a reload, a URL naming a draft the
 * first send re-keyed is redirected onto the row that send created, and a new
 * chat started while an app is kept beside it names that app in the URL it
 * lands on.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, createRef } from "react";

import { client as daemonClient } from "@/generated/daemon/client.gen";
import { stubViewportAxes } from "@/hooks/viewport-axes.test-helper";
import {
  readStoredDraftReplacements,
  useConversationStore,
} from "@/stores/conversation-store";
import { useViewerStore } from "@/stores/viewer-store";
import {
  SAMPLE_APP,
  showOpenAppRoute,
  showPath,
} from "@/stores/open-app.test-helper";
import {
  conversationListPrefix,
  conversationListQueryKey,
} from "@/utils/conversation-list-keys";
import {
  listPage,
  type RawConversationFixture,
  rawConversation,
} from "@/utils/conversation-list.test-helper";
import { saveLastViewedConversationId } from "@/utils/last-viewed-conversation-storage";
import { routes } from "@/utils/routes";
import type { Conversation } from "@/types/conversation-types";

import { spyOn } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  NavigationType,
  RouterProvider,
  useLocation,
  useNavigate,
  useParams,
} from "react-router";
import {
  currentEntryState,
  navigateToConversation,
} from "@/utils/conversation-navigation";

import { Route, Routes } from "react-router";
import { conversationIdForPath } from "@/utils/routes";
import {
  ENCODED_SLASH_APP_PATH,
  ESCAPED_PREFIX_APP_PATH,
  MALFORMED_APP_PATH,
  MALFORMED_CONVERSATION_PATH,
  MALFORMED_CONVERSATION_WITH_APP_PATH,
  RAW_ENCODED_SLASH_APP_PATH,
} from "@/utils/routes.test-helper";

const ASSISTANT_ID = "asst-1";

/* The drained foreground list never resolves in these tests; the gate is
   the real one, composed over the two stubs above. */
const realQueries = await import("@/hooks/conversation-queries");
mock.module("@/hooks/conversation-queries", () => ({
  ...realQueries,
  useConversationListQuery: () => ({
    conversations: [],
    isLoading: true,
    isPending: true,
    isError: false,
    error: null,
    hasData: false,
    hasMore: false,
    refetch: () => {},
  }),
}));

/* A completed page fetch posts to the telemetry ingest, which has no
   listener here. */
mock.module("@/lib/telemetry/client-perf", () => ({
  emitClientPerfEvent: () => {},
  setClientPerfBootId: () => {},
  __resetClientPerfForTests: () => {},
}));

mock.module("@/domains/chat/hooks/use-conversation-history", () => ({
  useConversationHistory: () => ({ pagination: {} }),
}));

const navigateMock = mock((_to: string, _opts?: unknown) => Promise.resolve());
const realReactRouter = await import("react-router");
mock.module("react-router", () => ({
  ...realReactRouter,
  useNavigate: () => navigateMock,
}));

const realDesignLibrary = await import("@mycadet/design-library");
mock.module("@mycadet/design-library", () => ({
  ...realDesignLibrary,
  toast: { error: () => {} },
}));

mock.module("@/lib/error-reporting/capture-error", () => ({
  captureError: () => {},
}));

/* Not a native shell: no new-chat draft is minted on cold launch. Spread
   over the real module so its other exports survive for the rest of the
   import graph. */
const realPlatformDetection = await import("@/runtime/platform-detection");
mock.module("@/runtime/platform-detection", () => ({
  ...realPlatformDetection,
  isNativeMobile: () => false,
}));

const { useConversationLoader } =
  await import("@/domains/chat/hooks/use-conversation-loader");

/** Requests the loader made, by URL, so a test can assert what it asked. */
let requests: string[] = [];
/** The query of every list request, in order, so a test can assert the ask. */
let listQueries: Record<string, unknown>[] = [];
let byIdRow: RawConversationFixture | null = null;
let listRows: RawConversationFixture[] = [];
/** Rows the daemon appends to an unfiltered page one beyond the limit. */
let pinnedExtras: RawConversationFixture[] = [];
/** How many upcoming requests answer 503 before the stub recovers. */
let failNextRequests = 0;
/**
 * Whether the stub honors `foregroundOnly`. `false` plays an assistant that
 * predates the parameter: it ignores it and answers with the unfiltered
 * listing, appended pins and all.
 */
let daemonFiltersForeground = true;

/**
 * The stub's foreground rule, the daemon's `notBackgroundVisibilitySql`: an
 * unsurfaced background or scheduled run is dropped; a surfaced one stays.
 */
function isForegroundFixture(row: RawConversationFixture): boolean {
  return (
    row.surfacedAt != null ||
    (row.conversationType !== "background" &&
      row.conversationType !== "scheduled")
  );
}

function stubDaemon() {
  daemonClient.get = mock(
    async (options: {
      url: string;
      path?: Record<string, string>;
      query?: Record<string, unknown>;
    }) => {
      const url = options.url;
      requests.push(url);
      if (failNextRequests > 0) {
        failNextRequests -= 1;
        return {
          data: null,
          error: { message: "waking" },
          response: new Response(null, { status: 503 }),
        };
      }
      if (url.endsWith("/conversations/{id}")) {
        if (!byIdRow) {
          return {
            data: null,
            error: { message: "not found" },
            response: new Response(null, { status: 404 }),
          };
        }
        const body = { conversation: rawConversation(byIdRow) };
        return {
          data: body,
          error: null,
          response: new Response(JSON.stringify(body), { status: 200 }),
        };
      }
      if (url.endsWith("/conversations")) {
        listQueries.push(options.query ?? {});
        const limit = Number(options.query?.limit ?? 50);
        const offset = Number(options.query?.offset ?? 0);
        const filtered =
          daemonFiltersForeground && options.query?.foregroundOnly === "true";
        const source = filtered
          ? listRows.filter(isForegroundFixture)
          : listRows;
        const body = {
          conversations: [
            ...source.slice(offset, offset + limit),
            ...(offset === 0 && !filtered ? pinnedExtras : []),
          ].map(rawConversation),
          hasMore: source.length > offset + limit,
        };
        return {
          data: body,
          error: null,
          response: new Response(JSON.stringify(body), { status: 200 }),
        };
      }
      throw new Error(`unexpected request ${url}`);
    },
  ) as typeof daemonClient.get;
}

const originalGet = daemonClient.get;

function renderColdBoot(
  queryClient: QueryClient,
  urlConversationId: string | null = null,
) {
  return renderHook(
    () =>
      useConversationLoader({
        assistantId: ASSISTANT_ID,
        activeConversationId: null,
        urlConversationId,
        searchParams: new URLSearchParams(),
        activeConversation: undefined,
        refreshEpoch: 0,
        onboardingDraftConversationIdRef: createRef<string | null>() as {
          current: string | null;
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
}

async function landedOn(): Promise<string> {
  await waitFor(() => {
    expect(navigateMock).toHaveBeenCalled();
  });
  return (navigateMock.mock.calls[0] as unknown as [string])[0];
}

beforeEach(() => {
  requests = [];
  listQueries = [];
  byIdRow = null;
  listRows = [];
  pinnedExtras = [];
  failNextRequests = 0;
  daemonFiltersForeground = true;
  navigateMock.mockClear();
  useConversationStore.setState({
    activeConversationId: null,
    draftReplacements: new Map(),
  });
  localStorage.clear();
  sessionStorage.clear();
  stubDaemon();
});

afterEach(() => {
  cleanup();
  daemonClient.get = originalGet;
});

describe("useConversationLoader cold-boot landing", () => {
  test("resumes the stored conversation from one by-id read, without the list", async () => {
    saveLastViewedConversationId(ASSISTANT_ID, "old-visible");
    byIdRow = { id: "old-visible" };

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("old-visible");
    /* One request, the by-id read; the list was never asked. */
    expect(requests).toEqual([
      "/v1/assistants/{assistant_id}/conversations/{id}",
    ]);
  });

  test("lands on the newest foreground conversation when the stored one is gone", async () => {
    /* "Gone" is the daemon's answer for a deleted row and for a legacy
       private row the listing hides (the by-id route declines those; the
       wire type could not carry "private" anyway). */
    saveLastViewedConversationId(ASSISTANT_ID, "deleted");
    byIdRow = null;
    listRows = [{ id: "newest" }, { id: "older" }];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("newest");
    expect(requests).toEqual([
      "/v1/assistants/{assistant_id}/conversations/{id}",
      "/v1/assistants/{assistant_id}/conversations",
    ]);
    /* One row, filtered by the daemon: the client neither pages nor
       re-derives which rows are foreground. */
    expect(listQueries).toEqual([
      { foregroundOnly: "true", limit: 1, offset: 0 },
    ]);
  });

  test("does not implicitly resume a stored background run", async () => {
    saveLastViewedConversationId(ASSISTANT_ID, "heartbeat");
    byIdRow = { id: "heartbeat", conversationType: "background" };
    listRows = [{ id: "newest" }];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("newest");
  });

  test("with nothing stored, reads the newest foreground row and caches nothing under the list prefix", async () => {
    listRows = [{ id: "newest" }, { id: "older" }, { id: "oldest" }];
    const queryClient = new QueryClient();

    renderColdBoot(queryClient);

    expect(await landedOn()).toContain("newest");
    expect(requests).toEqual(["/v1/assistants/{assistant_id}/conversations"]);
    /* A plain fetch, not a query: nothing the prefix scanners could mistake
       for a list cache. */
    expect(
      queryClient.getQueriesData({
        queryKey: conversationListPrefix(ASSISTANT_ID),
      }),
    ).toEqual([]);
  });

  test("lands on the first chat past any number of unselectable rows, in one request", async () => {
    /* The standard listing admits background runs filed in custom groups,
       so its newest rows can all be runs; the daemon's filter skips them, so
       the first chat is one row away however deep it sits. */
    listRows = [
      ...Array.from({ length: 300 }, (_, i) => ({
        id: `bg-${i}`,
        conversationType: "background" as const,
        groupId: "grp-1",
      })),
      { id: "deep-chat" },
    ];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("deep-chat");
    expect(requests.filter((u) => u.endsWith("/conversations"))).toHaveLength(
      1,
    );
  });

  test("a surfaced background run is a landing, not evidence of an older assistant", async () => {
    /* The daemon's filter keeps surfaced runs and so does the client's
       selectability rule; the two have to agree here, or a current
       assistant's honest first row would send the loader down the paged
       search. */
    listRows = [
      {
        id: "surfaced-run",
        conversationType: "background",
        surfacedAt: 1704067200000,
      },
      { id: "older-chat" },
    ];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("surfaced-run");
    expect(requests.filter((u) => u.endsWith("/conversations"))).toHaveLength(
      1,
    );
  });

  describe("an assistant that predates foregroundOnly", () => {
    /* Such an assistant ignores the parameter and answers with the newest
       row of the unfiltered listing. When that row is a chat it is the same
       answer a filtering assistant gives; when it is not, the loader knows
       the filter was not applied and pages through the list itself. */
    beforeEach(() => {
      daemonFiltersForeground = false;
    });

    test("a newest row that is a chat is the landing, in one request", async () => {
      listRows = [{ id: "newest" }, { id: "older" }];

      renderColdBoot(new QueryClient());

      expect(await landedOn()).toContain("newest");
      expect(requests.filter((u) => u.endsWith("/conversations"))).toHaveLength(
        1,
      );
    });

    test("a newest row that is not a chat proves the filter was ignored, and the loader pages", async () => {
      listRows = [
        { id: "bg-in-group", conversationType: "background", groupId: "grp-1" },
        { id: "first-chat" },
      ];

      renderColdBoot(new QueryClient());

      expect(await landedOn()).toContain("first-chat");
      /* The one-row read, then page one of the unfiltered list. */
      expect(listQueries).toEqual([
        { foregroundOnly: "true", limit: 1, offset: 0 },
        { limit: 50, offset: 0 },
      ]);
    });

    test("keeps looking past page one when it has no chat, and stops after the 200 newest rows", async () => {
      /* 60 background runs in a custom group lead the list; the first chat
         sits on page two. The stub pages by the server's own offset
         arithmetic. Request counts include the one-row read that detected
         the older assistant. */
      listRows = [
        ...Array.from({ length: 60 }, (_, i) => ({
          id: `bg-${i}`,
          conversationType: "background" as const,
          groupId: "grp-1",
        })),
        { id: "first-chat" },
      ];
      renderColdBoot(new QueryClient());
      expect(await landedOn()).toContain("first-chat");
      expect(requests.filter((u) => u.endsWith("/conversations"))).toHaveLength(
        3,
      );

      cleanup();
      navigateMock.mockClear();
      requests = [];
      useConversationStore.setState({ activeConversationId: null });

      /* 300 unselectable rows before the first chat: the search stops after
         four pages and lands on the assistant itself rather than scanning
         on. */
      listRows = [
        ...Array.from({ length: 300 }, (_, i) => ({
          id: `bg-${i}`,
          conversationType: "background" as const,
          groupId: "grp-1",
        })),
        { id: "deep-chat" },
      ];
      renderColdBoot(new QueryClient());
      const landing = await landedOn();
      expect(landing).toContain(ASSISTANT_ID);
      expect(landing).not.toContain("deep-chat");
      expect(requests.filter((u) => u.endsWith("/conversations"))).toHaveLength(
        5,
      );
    });

    test("pages by the server's page size, not by rows received, so appended pinned rows skip nothing", async () => {
      /* Page one is 50 rows plus 2 appended pinned rows, all unselectable;
         the first chat is row 51 in server order, so an offset advanced by
         rows received (52) would skip it. */
      pinnedExtras = [
        { id: "pin-a", conversationType: "background", groupId: "grp-1" },
        { id: "pin-b", conversationType: "background", groupId: "grp-1" },
      ];
      listRows = [
        ...Array.from({ length: 50 }, (_, i) => ({
          id: `bg-${i}`,
          conversationType: "background" as const,
          groupId: "grp-1",
        })),
        { id: "row-51-chat" },
      ];
      renderColdBoot(new QueryClient());
      expect(await landedOn()).toContain("row-51-chat");
    });

    test("an appended pin older than the window does not pre-empt a newer chat on page two", async () => {
      /* The window's 50 newest rows are all unselectable; the daemon appends
         an old pinned chat beyond the window; a newer (still selectable)
         chat leads page two. Recency order: bg rows (100..51), the page-two
         chat (30), the appended pin (1). */
      pinnedExtras = [{ id: "old-pin", isPinned: true, lastMessageAt: 1 }];
      listRows = [
        ...Array.from({ length: 50 }, (_, i) => ({
          id: `bg-${i}`,
          conversationType: "background" as const,
          groupId: "grp-1",
          lastMessageAt: 100 - i,
        })),
        { id: "page-two-chat", lastMessageAt: 30 },
      ];

      renderColdBoot(new QueryClient());

      expect(await landedOn()).toContain("page-two-chat");
    });

    test("an appended pin newer than everything past the window wins", async () => {
      pinnedExtras = [{ id: "newer-pin", isPinned: true, lastMessageAt: 40 }];
      listRows = [
        ...Array.from({ length: 50 }, (_, i) => ({
          id: `bg-${i}`,
          conversationType: "background" as const,
          groupId: "grp-1",
          lastMessageAt: 100 - i,
        })),
        { id: "page-two-chat", lastMessageAt: 30 },
      ];

      renderColdBoot(new QueryClient());

      expect(await landedOn()).toContain("newer-pin");
    });
  });

  test("retries a transient failure before falling back", async () => {
    saveLastViewedConversationId(ASSISTANT_ID, "old-visible");
    byIdRow = { id: "old-visible" };
    failNextRequests = 1;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
    });

    renderColdBoot(queryClient);

    expect(await landedOn()).toContain("old-visible");
    expect(requests).toHaveLength(2);
  });

  test("does not resume a stored conversation that has since been archived", async () => {
    saveLastViewedConversationId(ASSISTANT_ID, "archived-chat");
    byIdRow = { id: "archived-chat", archivedAt: 1704067200000 };
    listRows = [{ id: "newest" }];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain("newest");
  });

  test("reads the newest selectable row from a warm drained cache instead of the server", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      conversationListQueryKey(ASSISTANT_ID),
      listPage([
        /* An optimistic archive leaves the row in place, archived, until
           the settle refetch; it is not a landing. */
        {
          conversationId: "just-archived",
          archivedAt: 1704067200000,
        } as Conversation,
        { conversationId: "cached-newest" } as Conversation,
        { conversationId: "cached-older" } as Conversation,
      ]),
    );

    renderColdBoot(queryClient);

    expect(await landedOn()).toContain("cached-newest");
    expect(requests).toEqual([]);
  });

  test("lands on the assistant itself when there is nothing to land on", async () => {
    listRows = [];

    renderColdBoot(new QueryClient());

    expect(await landedOn()).toContain(ASSISTANT_ID);
  });
});

describe("URL path is kept when it already names the key", () => {
  test("leaves an app viewer URL that already names the resolved key alone", async () => {
    showPath(routes.conversation("c1", SAMPLE_APP.appId));

    renderColdBoot(new QueryClient(), "c1");

    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe("c1");
    });
    /* A rewrite here would drop the app segment on every reload. */
    expect(navigateMock).not.toHaveBeenCalled();
  });

  test("rewrites an index landing to the conversation it resolved", async () => {
    showPath(routes.assistant);
    saveLastViewedConversationId(ASSISTANT_ID, "stored-chat");
    byIdRow = { id: "stored-chat" };

    renderColdBoot(new QueryClient());

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("stored-chat"),
        { replace: true },
      );
    });
    expect(useConversationStore.getState().activeConversationId).toBe(
      "stored-chat",
    );
  });
});

describe("a URL naming a retired draft", () => {
  /* The entries the open pushed still name the draft; the row is under the id
     the send came back with, and nothing else resolves one to the other. */
  beforeEach(() => {
    useConversationStore
      .getState()
      .recordDraftReplacement("draft-1", "conv-server-1");
  });

  test("redirects onto the row the send created", async () => {
    showPath(routes.conversation("draft-1"));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1"),
        { replace: true },
      );
    });
  });

  test("keeps the app segment, so the redirect does not close the app", async () => {
    showPath(routes.conversation("draft-1", SAMPLE_APP.appId));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1", SAMPLE_APP.appId),
        { replace: true },
      );
    });
  });

  test("redirects after a reload, which keeps the entry but not the store", async () => {
    /* The reload's store is seeded from the tab's storage alone: an empty key
       would leave this assignment with nothing to redirect. */
    useConversationStore.setState({
      draftReplacements: readStoredDraftReplacements(),
    });
    showPath(routes.conversation("draft-1"));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1"),
        { replace: true },
      );
    });
  });

  test("leaves the row itself alone, so the redirect cannot loop", async () => {
    showPath(routes.conversation("conv-server-1"));

    renderColdBoot(new QueryClient(), "conv-server-1");

    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe(
        "conv-server-1",
      );
    });
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("startNewConversation carries the app the viewer keeps", () => {
  let restoreViewport: (() => void) | undefined;

  beforeEach(() => {
    /* A wide viewport, the only shape with a side-by-side app layout. */
    restoreViewport = stubViewportAxes({ narrow: false, coarsePointer: false });
    showPath(routes.conversation("c1"));
  });

  afterEach(() => {
    restoreViewport?.();
    useViewerStore.getState().reset();
  });

  /** The path the loader navigated to for a fresh draft, and that draft's id. */
  async function startFreshChat(): Promise<{ draftId: string; path: string }> {
    const { result } = renderColdBoot(new QueryClient(), "c1");
    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe("c1");
    });
    navigateMock.mockClear();
    act(() => {
      result.current.startNewConversation();
    });
    const draftId = useConversationStore.getState().activeConversationId;
    if (draftId === null || draftId === "c1") {
      throw new Error("expected a fresh draft to be selected");
    }
    return {
      draftId,
      path: (navigateMock.mock.calls[0] as unknown as [string])[0],
    };
  }

  test("names the open app, so the new chat opens beside it", async () => {
    showOpenAppRoute({ conversationId: "c1" });

    const { draftId, path } = await startFreshChat();

    expect(path).toBe(routes.conversation(draftId, SAMPLE_APP.appId));
    expect(path).toEndWith(`/app/${SAMPLE_APP.appId}`);
  });

  test("names no app when the viewer is on the chat", async () => {
    const { draftId, path } = await startFreshChat();

    expect(path).toBe(routes.conversation(draftId));
  });
});

// merged from clients/web/src/domains/chat/hooks/app-route-history.test.tsx
/**
 * The app viewer's history, exercised through the real pieces: a memory
 * router, the real viewer store and its daemon-backed load, the real
 * `useAppRouteSync`, the real open and close helpers, and the real
 * `useConversationLoader` on the routes a test asks for it.
 *
 * What the seams here are for: the daemon POST can be held open, so a test can
 * leave the URL while a load is in flight and settle it afterwards, the daemon
 * GET answers empty so the loader's list and transcript reads ask nobody, and
 * the window is mirrored from the router, since the imperative helpers read
 * `window.location`.
 */

const AppRouteHistory__ASSISTANT_ID = "asst-1";
const AppRouteHistory__APP_ID = "app-1";
const AppRouteHistory__CONV_ID = "c1";
const AppRouteHistory__OTHER_CONV_ID = "c2";
const AppRouteHistory__DRAFT_CONV_ID = "draft-1";
/** The id the daemon mints for the draft's first message. */
const AppRouteHistory__SERVER_CONV_ID = "conv-server-1";
const AppRouteHistory__LIBRARY_PATH = routes.library.root;
const AppRouteHistory__CONVERSATION_PATH = routes.conversation(
  AppRouteHistory__CONV_ID,
);
const AppRouteHistory__APP_PATH = routes.conversation(
  AppRouteHistory__CONV_ID,
  AppRouteHistory__APP_ID,
);

/** An app-open request the test holds, to settle once the URL has moved. */
interface PendingOpen {
  appId: string;
  resolve: () => void;
  reject: () => void;
}

let AppRouteHistory__pendingOpens: PendingOpen[];
let AppRouteHistory__holdOpens: boolean;
let AppRouteHistory__openRequests: number;

function AppRouteHistory__appOpenBody(appId: string) {
  return {
    appId,
    dirName: "support-monitor",
    name: "Support Monitor",
    html: "<h1>App</h1>",
    origin: `https://${appId}.example`,
  };
}

/** The envelope the daemon returns for an app that is gone. */
const AppRouteHistory__APP_GONE = {
  error: {
    code: "NOT_FOUND",
    message: `App not found: ${AppRouteHistory__APP_ID}`,
  },
};

function AppRouteHistory__ConversationRoute() {
  const { conversationId, appId } = useParams<{
    conversationId: string;
    appId: string;
  }>();
  const assistantId = useActiveAssistantId();
  const navigate = useNavigate();
  const location = useLocation();
  const openApp = useOpenAppFromChat();
  const { handleCloseApp } = useAppViewerRouteHandlers();

  useAppRouteSync(assistantId, conversationId ?? null, appId ?? null);

  return (
    <>
      <button onClick={() => void openApp(AppRouteHistory__APP_ID)}>
        Open app
      </button>
      <button onClick={handleCloseApp}>Close app</button>
      <button
        onClick={() => closeAppRoute(navigate, { state: location.state })}
      >
        System back
      </button>
      <LocationMirror />
    </>
  );
}

/**
 * The conversation route under the loader the chat page mounts, for the tests
 * that need a URL naming a retired draft resolved to its server row. The
 * loader sits above `AppRouteHistory__ConversationRoute`, so the mirror inside it writes the
 * window before the loader reads it, which is the order the real window is
 * already in.
 */
function AppRouteHistory__ConversationRouteWithLoader() {
  const { conversationId } = useParams<{ conversationId: string }>();
  const assistantId = useActiveAssistantId();

  useConversationLoader({
    assistantId,
    activeConversationId: conversationId ?? null,
    urlConversationId: conversationId ?? null,
    searchParams: new URLSearchParams(),
    activeConversation: undefined,
    refreshEpoch: 0,
    onboardingDraftConversationIdRef: createRef<string | null>() as {
      current: string | null;
    },
  });

  return <AppRouteHistory__ConversationRoute />;
}

function AppRouteHistory__LibraryStandIn() {
  const openApp = useOpenAppFromChat();
  return (
    <>
      <span>Library</span>
      <button onClick={() => void openApp(AppRouteHistory__APP_ID)}>
        Open app from Library
      </button>
      <LocationMirror />
    </>
  );
}

function AppRouteHistory__renderHistory(
  initialEntries: string[],
  options?: { withLoader?: boolean },
) {
  const element =
    options?.withLoader === true ? (
      <AppRouteHistory__ConversationRouteWithLoader />
    ) : (
      <AppRouteHistory__ConversationRoute />
    );
  const router = createMemoryRouter(
    [
      {
        path: AppRouteHistory__LIBRARY_PATH,
        element: <AppRouteHistory__LibraryStandIn />,
      },
      { path: routes.conversation(":conversationId"), element },
      { path: routes.conversation(":conversationId", ":appId"), element },
    ],
    { initialEntries, initialIndex: initialEntries.length - 1 },
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const AppRouteHistory__viewport = liveViewportAxesStub();
const AppRouteHistory__viewerSnapshot = useViewerStore.getState();
const AppRouteHistory__conversationSnapshot = useConversationStore.getState();
const AppRouteHistory__selectionSnapshot =
  useResolvedAssistantStore.getState();

beforeEach(() => {
  AppRouteHistory__pendingOpens = [];
  AppRouteHistory__holdOpens = false;
  AppRouteHistory__openRequests = 0;
  AppRouteHistory__viewport.set({ narrow: false, coarsePointer: false });
  useSetupLocalAssistant(AppRouteHistory__ASSISTANT_ID);
  useConversationStore.setState({
    activeConversationId: AppRouteHistory__CONV_ID,
  });
  spyOn(daemonClient, "post").mockImplementation((async (options: {
    url: string;
    path: { id: string };
  }) => {
    if (!options.url.endsWith("/apps/{id}/open")) {
      throw new Error(`Unexpected request: ${options.url}`);
    }
    AppRouteHistory__openRequests++;
    const appId = options.path.id;
    if (!AppRouteHistory__holdOpens) {
      return { data: AppRouteHistory__appOpenBody(appId) };
    }
    return new Promise((resolve, reject) => {
      AppRouteHistory__pendingOpens.push({
        appId,
        resolve: () => resolve({ data: AppRouteHistory__appOpenBody(appId) }),
        reject: () => reject(AppRouteHistory__APP_GONE),
      });
    });
  }) as unknown as typeof daemonClient.post);
  /* Every read the loader mounts, answered empty: this suite is about the
     history entries, not about what a conversation holds. */
  spyOn(daemonClient, "get").mockImplementation((async () => ({
    data: { conversations: [], messages: [], hasMore: false },
    error: null,
    response: new Response("{}", { status: 200 }),
  })) as unknown as typeof daemonClient.get);
});

afterEach(() => {
  cleanup();
  AppRouteHistory__viewport.restore();
  mock.restore();
  useViewerStore.setState(AppRouteHistory__viewerSnapshot, true);
  useConversationStore.setState(AppRouteHistory__conversationSnapshot, true);
  useResolvedAssistantStore.setState(
    AppRouteHistory__selectionSnapshot,
    true,
  );
});

function AppRouteHistory__click(name: string): void {
  fireEvent.AppRouteHistory__click(screen.getByRole("button", { name }));
}

/** Waits for the app the URL names to be loaded into the viewer. */
async function waitForAppOpen(): Promise<void> {
  await waitFor(() =>
    expect(useViewerStore.getState().openedAppState).not.toBeNull(),
  );
}

type TestRouter = ReturnType<typeof AppRouteHistory__renderHistory>;

/** What the chat page hands an app action: its navigate and the entry it is on. */
function AppRouteHistory__appActionContext(router: TestRouter) {
  return {
    navigate: router.navigate,
    isMobile: false,
    state: router.state.location.state,
  };
}

/** Counts the entries `run` pushes, for a move that is meant to push none. */
async function pushesDuring(
  router: TestRouter,
  run: () => Promise<void>,
): Promise<number> {
  let pushes = 0;
  const unsubscribe = router.subscribe((state) => {
    if (state.historyAction === NavigationType.Push) {
      pushes++;
    }
  });
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return pushes;
}

describe("app route history", () => {
  test("Back closes the app and Forward reopens it from the route", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    expect(router.state.location.pathname).toBe(AppRouteHistory__APP_PATH);

    await act(async () => router.navigate(-1));
    await waitFor(() =>
      expect(useViewerStore.getState().activeAppId).toBeNull(),
    );
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__CONVERSATION_PATH,
    );
    expect(useViewerStore.getState().mainView).toBe("chat");

    await act(async () => router.navigate(1));
    await waitForAppOpen();
    expect(router.state.location.pathname).toBe(AppRouteHistory__APP_PATH);
    expect(AppRouteHistory__openRequests).toBe(2);

    router.dispose();
  });

  test("returning to an app whose request fails drops the segment, on one request", async () => {
    AppRouteHistory__holdOpens = true;
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(1),
    );

    await act(async () => router.navigate(AppRouteHistory__LIBRARY_PATH));
    expect(await screen.findByText("Library")).toBeDefined();
    await act(async () => router.navigate(-1));
    await act(async () => {
      AppRouteHistory__pendingOpens[0].reject();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    const viewer = useViewerStore.getState();
    expect(viewer.activeAppId).toBeNull();
    expect(viewer.openedAppState).toBeNull();
    expect(viewer.mainView).toBe("chat");
    expect(AppRouteHistory__openRequests).toBe(1);

    router.dispose();
  });

  test("a failed load pops the entry the open recorded", async () => {
    AppRouteHistory__holdOpens = true;
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(1),
    );
    await act(async () => {
      AppRouteHistory__pendingOpens[0].reject();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Pop);

    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__LIBRARY_PATH,
    );

    router.dispose();
  });

  test("a reload that joined the request in flight pops once", async () => {
    AppRouteHistory__holdOpens = true;
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(1),
    );
    // The second AppRouteHistory__click lands on the app's own route, so it reloads in place
    // and joins the request the route sync started.
    AppRouteHistory__click("Open app");
    await waitFor(() =>
      expect(useViewerStore.getState().appLoad).not.toBeNull(),
    );
    expect(AppRouteHistory__openRequests).toBe(1);
    expect(AppRouteHistory__pendingOpens).toHaveLength(1);

    await act(async () => {
      AppRouteHistory__pendingOpens[0].reject();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Pop);

    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__LIBRARY_PATH,
    );

    router.dispose();
  });

  test("a failed load on a deep-linked app replaces its entry", async () => {
    AppRouteHistory__holdOpens = true;
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__APP_PATH,
    ]);

    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(1),
    );
    await act(async () => {
      AppRouteHistory__pendingOpens[0].reject();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Replace);

    router.dispose();
  });

  test("an abandoned request cannot close the app a newer one opened", async () => {
    AppRouteHistory__holdOpens = true;
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(1),
    );

    await act(async () => router.navigate(-1));
    await act(async () => router.navigate(1));
    await waitFor(() =>
      expect(AppRouteHistory__pendingOpens).toHaveLength(2),
    );
    expect(AppRouteHistory__openRequests).toBe(2);

    await act(async () => {
      AppRouteHistory__pendingOpens[1].resolve();
      await Promise.resolve();
    });
    await waitForAppOpen();
    await act(async () => {
      AppRouteHistory__pendingOpens[0].reject();
      await Promise.resolve();
    });

    expect(useViewerStore.getState().openedAppState).not.toBeNull();
    expect(router.state.location.pathname).toBe(AppRouteHistory__APP_PATH);

    router.dispose();
  });

  test.each([false, true])(
    "closing an app opened from its conversation pops that entry (narrow: %p)",
    async (narrow) => {
      AppRouteHistory__viewport.set({ narrow, coarsePointer: narrow });
      const router = AppRouteHistory__renderHistory([
        AppRouteHistory__LIBRARY_PATH,
        AppRouteHistory__CONVERSATION_PATH,
      ]);

      AppRouteHistory__click("Open app");
      await waitForAppOpen();
      AppRouteHistory__click("Close app");

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          AppRouteHistory__CONVERSATION_PATH,
        ),
      );
      expect(router.state.historyAction).toBe(NavigationType.Pop);

      await act(async () => router.navigate(-1));
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__LIBRARY_PATH,
      );

      router.dispose();
    },
  );

  test("closing an app opened from the Library replaces its entry", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
    ]);

    AppRouteHistory__click("Open app from Library");
    await waitForAppOpen();
    AppRouteHistory__click("Close app");

    await waitFor(() =>
      expect(router.state.historyAction).toBe(NavigationType.Replace),
    );
    expect(useConversationStore.getState().activeConversationId).toBe(
      router.state.location.pathname.slice(`${routes.conversations}/`.length),
    );

    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__LIBRARY_PATH,
    );

    router.dispose();
  });

  test("relays from the app stay on its entry and the close still pops", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    const opened = {
      appEntry: {
        appId: AppRouteHistory__APP_ID,
        returnTo: AppRouteHistory__CONVERSATION_PATH,
      },
    };
    expect(router.state.location.state).toEqual(opened);

    const pushes = await pushesDuring(router, async () => {
      for (const prompt of ["one", "two"]) {
        await act(async () => {
          handleAppViewerAction(
            AppRouteHistory__appActionContext(router),
            "relay_prompt",
            {
              prompt,
            },
          );
        });
      }
    });

    // Each relay stands in for the entry it is dispatched from, so the stack
    // is the depth the open left it at and Back reaches no earlier relay.
    expect(pushes).toBe(0);
    expect(router.state.location.pathname).toBe(AppRouteHistory__APP_PATH);
    expect(router.state.location.search).toContain("prompt=two");
    expect(router.state.location.search).toContain("relay=");
    expect(hasAutoSendPromptState(router.state.location.state)).toBe(true);
    expect(router.state.location.state).toMatchObject(opened);

    await act(async () => {
      handleAppViewerAction(
        AppRouteHistory__appActionContext(router),
        "set_view",
        {
          view: "chat",
        },
      );
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Pop);

    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__LIBRARY_PATH,
    );

    router.dispose();
  });

  test("a relay into a new conversation closes onto the conversation it started", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();

    await act(async () => {
      handleAppViewerAction(
        AppRouteHistory__appActionContext(router),
        "relay_prompt",
        {
          prompt: "start something",
          conversation: "new",
        },
      );
    });
    const draftId = useConversationStore.getState().activeConversationId;
    expect(draftId).not.toBe(AppRouteHistory__CONV_ID);
    expect(router.state.location.pathname).toBe(
      routes.conversation(draftId!, AppRouteHistory__APP_ID),
    );

    /* The draft's first send mints the row's id, records the replacement, and
       rewrites this entry in place, re-keying what the entry records to the
       conversation it now names. */
    await act(async () => {
      const conversation = useConversationStore.getState();
      conversation.recordDraftReplacement(
        draftId!,
        AppRouteHistory__SERVER_CONV_ID,
      );
      conversation.setActiveConversationId(AppRouteHistory__SERVER_CONV_ID);
      void router.navigate(
        routes.conversation(
          AppRouteHistory__SERVER_CONV_ID,
          AppRouteHistory__APP_ID,
        ),
        {
          replace: true,
          state: carriedAppEntryState(
            currentEntryState(),
            AppRouteHistory__SERVER_CONV_ID,
          ),
        },
      );
    });

    await act(async () => {
      handleAppViewerAction(
        AppRouteHistory__appActionContext(router),
        "set_view",
        {
          view: "chat",
        },
      );
    });

    /* The relay started this conversation, so the close stays on it. A pop
       would land on the conversation the app was opened from and leave the
       one the user is talking in reachable only by Forward. */
    await waitFor(() =>
      expect(router.state.historyAction).toBe(NavigationType.Replace),
    );
    expect(router.state.location.pathname).toBe(
      routes.conversation(AppRouteHistory__SERVER_CONV_ID),
    );

    await act(async () => router.navigate(-1));
    expect(router.state.location.pathname).toBe(
      AppRouteHistory__CONVERSATION_PATH,
    );

    router.dispose();
  });

  test("an entry naming a retired draft is redirected in place and still pops on close", async () => {
    const router = AppRouteHistory__renderHistory(
      [
        AppRouteHistory__LIBRARY_PATH,
        routes.conversation(AppRouteHistory__DRAFT_CONV_ID),
      ],
      { withLoader: true },
    );

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    expect(router.state.location.pathname).toBe(
      routes.conversation(
        AppRouteHistory__DRAFT_CONV_ID,
        AppRouteHistory__APP_ID,
      ),
    );

    /* The user leaves, so the app entry is historical by the time the draft's
       first send comes back with the row's id. The send records the
       replacement and rewrites the active view, which is no longer this
       entry, so the entry still names the draft. */
    await act(async () => router.navigate(AppRouteHistory__LIBRARY_PATH));
    expect(await screen.findByText("Library")).toBeDefined();
    act(() => {
      useConversationStore
        .getState()
        .recordDraftReplacement(
          AppRouteHistory__DRAFT_CONV_ID,
          AppRouteHistory__SERVER_CONV_ID,
        );
    });

    await act(async () => router.navigate(-1));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        routes.conversation(
          AppRouteHistory__SERVER_CONV_ID,
          AppRouteHistory__APP_ID,
        ),
      ),
    );
    expect(router.state.location.state).toEqual({
      appEntry: {
        appId: AppRouteHistory__APP_ID,
        returnTo: routes.conversation(AppRouteHistory__SERVER_CONV_ID),
      },
    });

    AppRouteHistory__click("Close app");
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        routes.conversation(AppRouteHistory__SERVER_CONV_ID),
      ),
    );

    /* The close popped, so the entry behind is the one the open was pushed
       from. A replace would have left the retired draft there, and Back would
       redirect onto the row already on screen. */
    await act(async () => router.navigate(-1));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__LIBRARY_PATH,
      ),
    );

    router.dispose();
  });

  test("switching assistants under the app route reloads it", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    expect(AppRouteHistory__openRequests).toBe(1);

    // A switch leaves this route mounted, so the app on screen would otherwise
    // stay the previous assistant's while every other action uses the new one.
    await act(async () => {
      useSetupLocalAssistant("asst-2");
    });

    await waitFor(() =>
      expect(useViewerStore.getState().openedAppState?.assistantId).toBe(
        "asst-2",
      ),
    );
    expect(AppRouteHistory__openRequests).toBe(2);
    expect(router.state.location.pathname).toBe(AppRouteHistory__APP_PATH);

    router.dispose();
  });

  test("Back between two conversations sharing an app re-binds the split", async () => {
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    act(() => {
      navigateToConversation(router.navigate, AppRouteHistory__OTHER_CONV_ID);
    });

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        routes.conversation(
          AppRouteHistory__OTHER_CONV_ID,
          AppRouteHistory__APP_ID,
        ),
      ),
    );
    expect(useConversationStore.getState().editingConversationId).toBe(
      AppRouteHistory__OTHER_CONV_ID,
    );

    await act(async () => router.navigate(-1));
    await waitFor(() =>
      expect(useConversationStore.getState().editingConversationId).toBe(
        AppRouteHistory__CONV_ID,
      ),
    );
    expect(useViewerStore.getState().mainView).toBe("app-editing");

    await act(async () => router.navigate(-1));
    await waitFor(() =>
      expect(useViewerStore.getState().mainView).toBe("chat"),
    );
    expect(useConversationStore.getState().editingConversationId).toBeNull();

    router.dispose();
  });

  test("Android Back on a minimized app pops the entry the open recorded", async () => {
    AppRouteHistory__viewport.set({ narrow: true, coarsePointer: true });
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__LIBRARY_PATH,
      AppRouteHistory__CONVERSATION_PATH,
    ]);

    AppRouteHistory__click("Open app");
    await waitForAppOpen();
    act(() => {
      useViewerStore.setState({ isAppMinimized: true });
    });
    AppRouteHistory__click("System back");

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Pop);

    router.dispose();
  });

  test("Android Back on an app opened by a direct link replaces its entry", async () => {
    AppRouteHistory__viewport.set({ narrow: true, coarsePointer: true });
    const router = AppRouteHistory__renderHistory([
      AppRouteHistory__APP_PATH,
    ]);

    await waitForAppOpen();
    act(() => {
      useViewerStore.setState({ isAppMinimized: true });
    });
    AppRouteHistory__click("System back");

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        AppRouteHistory__CONVERSATION_PATH,
      ),
    );
    expect(router.state.historyAction).toBe(NavigationType.Replace);

    router.dispose();
  });
});

// merged from clients/web/src/utils/routes-params-parity.test.tsx
/**
 * The parser and `useParams` read the same URL the same way.
 *
 * `conversationIdForPath` / `appIdForPath` stand in for the route params
 * wherever an imperative helper has no hook to call, so a URL the two read
 * differently drops the app out of every route built through
 * `conversation-navigation`. The cases cover a baseline with no encoding, a
 * well-formed escape, a malformed escape in either segment, `%2F` inside a
 * param, and an escaped spelling of the route prefix.
 */

const routes_params_parity__PARAMS_TEST_ID = "route-params";
// The patterns `routes.tsx` mounts, spelled by the producer that writes them.
const routes_params_parity__APP_ROUTE = routes.conversation(
  ":conversationId",
  ":appId",
);
const routes_params_parity__CONVERSATION_ROUTE =
  routes.conversation(":conversationId");

function RoutesParamsParity__ParamsProbe() {
  const { conversationId, appId } = useParams<{
    conversationId?: string;
    appId?: string;
  }>();
  return (
    <span data-testid={routes_params_parity__PARAMS_TEST_ID}>
      {JSON.stringify({
        conversationId: conversationId ?? null,
        appId: appId ?? null,
      })}
    </span>
  );
}

/** What `useParams` yields for `pathname`, through the real router. */
function routes_params_parity__paramsAt(pathname: string): {
  conversationId: string | null;
  appId: string | null;
} {
  render(
    <MemoryRouter initialEntries={[pathname]}>
      <Routes>
        <Route
          path={routes_params_parity__APP_ROUTE}
          element={<RoutesParamsParity__ParamsProbe />}
        />
        <Route
          path={routes_params_parity__CONVERSATION_ROUTE}
          element={<RoutesParamsParity__ParamsProbe />}
        />
      </Routes>
    </MemoryRouter>,
  );
  return JSON.parse(
    screen.getByTestId(routes_params_parity__PARAMS_TEST_ID).textContent ??
      "{}",
  );
}

afterEach(cleanup);

describe("the parser yields the ids useParams yields", () => {
  const CASES = [
    routes.conversation("conv-1", "app-1"),
    routes.conversation("conv-1"),
    ENCODED_APP_PATH,
    // One malformed escape leaves every segment of the path raw.
    MALFORMED_CONVERSATION_WITH_APP_PATH,
    MALFORMED_APP_PATH,
    MALFORMED_CONVERSATION_PATH,
    // `%2F` is restored to `/` inside a param, decoded path or raw.
    ENCODED_SLASH_APP_PATH,
    RAW_ENCODED_SLASH_APP_PATH,
    // The router matches on the decoded path, so an escaped prefix matches.
    ESCAPED_PREFIX_APP_PATH,
  ];

  for (const pathname of CASES) {
    test(pathname, () => {
      expect({
        conversationId: conversationIdForPath(pathname),
        appId: appIdForPath(pathname),
      }).toEqual(routes_params_parity__paramsAt(pathname));
    });
  }
});
