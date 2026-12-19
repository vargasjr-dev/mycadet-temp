import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";

import * as sdkGen from "@/generated/daemon/sdk.gen";
import type { Conversation } from "@/types/conversation-types";
import type { ConversationListPage } from "@/utils/conversation-list-fetchers";
import {
  ARCHIVED_FILTER,
  conversationListQueryKey,
} from "@/utils/conversation-list-keys";
import { listPage } from "@/utils/conversation-list.test-helper";

type ArchiveImpl = (opts: {
  path: { assistant_id: string; id: string };
  throwOnError: boolean;
}) => Promise<{ data: undefined; response: { ok: boolean } }>;

let archiveImpl: ArchiveImpl = async () => ({
  data: undefined,
  response: { ok: true },
});
let unarchiveImpl: ArchiveImpl = async () => ({
  data: undefined,
  response: { ok: true },
});

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsByIdArchivePost: (opts: {
    path: { assistant_id: string; id: string };
    throwOnError: boolean;
  }) => archiveImpl(opts),
  conversationsByIdUnarchivePost: (opts: {
    path: { assistant_id: string; id: string };
    throwOnError: boolean;
  }) => unarchiveImpl(opts),
}));

mock.module("@/utils/haptics", () => ({
  haptic: { medium: () => {}, light: () => {} },
}));

const { useConversationActions } =
  await import("@/domains/chat/hooks/use-conversation-actions");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ASSISTANT_ID = "asst-1";

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return { conversationId: "conv-1", ...overrides };
}

function seedClient(conversations: Conversation[]): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    conversationListQueryKey(ASSISTANT_ID),
    listPage(conversations),
  );
  return client;
}

function setupHook(opts: {
  conversations: Conversation[];
  activeConversationId?: string | null;
}) {
  const client = seedClient(opts.conversations);
  const switchCalls: string[] = [];
  const startNewCalls: number[] = [];

  const { result } = renderHook(
    () =>
      useConversationActions({
        assistantId: ASSISTANT_ID,
        activeConversationId: opts.activeConversationId ?? null,
        conversations: opts.conversations,
        switchConversation: (conversationId: string) => {
          switchCalls.push(conversationId);
        },
        startNewConversation: () => {
          startNewCalls.push(Date.now());
        },
        prePinGroupIdsRef: { current: new Map() },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    },
  );

  return {
    result,
    client,
    switchCalls,
    startNewCalls,
  };
}

function readArchived(
  client: QueryClient,
  conversationId: string,
): number | undefined {
  const list = client.getQueryData<ConversationListPage>(
    conversationListQueryKey(ASSISTANT_ID),
  )?.conversations;
  return list?.find((c) => c.conversationId === conversationId)?.archivedAt;
}

/** Manually-controlled promise for staging in-flight API states in tests. */
function deferred<T = { data: undefined; response: { ok: boolean } }>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  archiveImpl = async () => ({ data: undefined, response: { ok: true } });
  unarchiveImpl = async () => ({ data: undefined, response: { ok: true } });
});

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

describe("handleArchiveConversation - optimistic update", () => {
  test("patches archivedAt in the cache before the API resolves", async () => {
    const conv = makeConversation({ conversationId: "conv-1" });
    const { result, client } = setupHook({ conversations: [conv] });

    const d = deferred();
    archiveImpl = () => d.promise;

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    expect(readArchived(client, "conv-1")).toEqual(expect.any(Number));

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("switches to the next foreground conversation before the API resolves", async () => {
    const archived = makeConversation({ conversationId: "active" });
    const next = makeConversation({ conversationId: "next" });
    const { result, switchCalls } = setupHook({
      conversations: [archived, next],
      activeConversationId: "active",
    });

    const d = deferred();
    archiveImpl = () => d.promise;

    await act(async () => {
      result.current.handleArchiveConversation(archived);
    });

    // The switch fires synchronously, before the network round trip.
    expect(switchCalls).toEqual(["next"]);

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("rolls back the cache patch when the API rejects", async () => {
    const conv = makeConversation({ conversationId: "conv-1" });
    const { result, client } = setupHook({ conversations: [conv] });

    archiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    await waitFor(() => {
      expect(readArchived(client, "conv-1")).toBeUndefined();
    });
  });

  test("invalidates conversation caches on success", async () => {
    const conv = makeConversation({ conversationId: "conv-1" });
    const { result, client } = setupHook({ conversations: [conv] });

    client.setQueryData(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      listPage([]),
    );
    const beforeState = client.getQueryState(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
    );
    expect(beforeState?.isInvalidated).toBe(false);

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("invalidates conversation caches even on error", async () => {
    const conv = makeConversation({ conversationId: "conv-1" });
    const { result, client } = setupHook({ conversations: [conv] });

    client.setQueryData(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      listPage([]),
    );

    archiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleArchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Unarchive
// ---------------------------------------------------------------------------

describe("handleUnarchiveConversation - optimistic update", () => {
  test("clears archivedAt in the cache before the API resolves", async () => {
    const conv = makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } = setupHook({ conversations: [conv] });

    const d = deferred();
    unarchiveImpl = () => d.promise;

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      expect(readArchived(client, "conv-1")).toBeUndefined();
    });

    await act(async () => {
      d.resolve({ data: undefined, response: { ok: true } });
    });
  });

  test("rolls back to the prior archivedAt when the API rejects", async () => {
    const conv = makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } = setupHook({ conversations: [conv] });

    unarchiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      expect(readArchived(client, "conv-1")).toBe(1234);
    });
  });

  test("invalidates conversation caches on success", async () => {
    const conv = makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } = setupHook({ conversations: [conv] });

    client.setQueryData(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      listPage([conv]),
    );
    const beforeState = client.getQueryState(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
    );
    expect(beforeState?.isInvalidated).toBe(false);

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });

  test("invalidates conversation caches even on error", async () => {
    const conv = makeConversation({
      conversationId: "conv-1",
      archivedAt: 1234,
    });
    const { result, client } = setupHook({ conversations: [conv] });

    client.setQueryData(
      conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      listPage([conv]),
    );

    unarchiveImpl = async () => {
      throw new Error("network failure");
    };

    await act(async () => {
      result.current.handleUnarchiveConversation(conv);
    });

    await waitFor(() => {
      const afterState = client.getQueryState(
        conversationListQueryKey(ASSISTANT_ID, ARCHIVED_FILTER),
      );
      expect(afterState?.isInvalidated).toBe(true);
    });
  });
});
