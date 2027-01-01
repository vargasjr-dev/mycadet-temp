import { queryOptions } from "@tanstack/react-query";

import {
  documentsByIdRevisionsByRevisionGet,
  documentsByIdRevisionsByRevisionRestorePost,
  documentsByIdRevisionsGet,
} from "@/generated/daemon/sdk.gen";
import type {
  DocumentsByIdRevisionsByRevisionRestorePostResponse,
  DocumentsByIdRevisionsGetResponse,
} from "@/generated/daemon/types.gen";

/** One saved version: the document as it stood before an edit replaced it. */
export type DocumentRevision =
  DocumentsByIdRevisionsGetResponse["revisions"][number];

export type RestoredDocument =
  DocumentsByIdRevisionsByRevisionRestorePostResponse;

/** Every query this file makes for one document shares this prefix. */
export function documentRevisionsQueryKey(
  assistantId: string,
  surfaceId: string,
) {
  return ["documentRevisions", assistantId, surfaceId];
}

/** A document's saved versions, newest first, without their content. */
export function documentRevisionsQueryOptions(
  assistantId: string,
  surfaceId: string,
) {
  return queryOptions({
    queryKey: [...documentRevisionsQueryKey(assistantId, surfaceId), "list"],
    queryFn: async (): Promise<DocumentRevision[]> => {
      const { data } = await documentsByIdRevisionsGet({
        path: { assistant_id: assistantId, id: surfaceId },
        throwOnError: true,
      });
      return data.revisions;
    },
    // An assistant that predates version history refuses every time.
    retry: false,
  });
}

/** One saved version with its content. A version never changes once saved. */
export function documentRevisionContentQueryOptions(
  assistantId: string,
  surfaceId: string,
  revision: number,
) {
  return queryOptions({
    queryKey: [
      ...documentRevisionsQueryKey(assistantId, surfaceId),
      "content",
      revision,
    ],
    queryFn: async (): Promise<string> => {
      const { data } = await documentsByIdRevisionsByRevisionGet({
        path: {
          assistant_id: assistantId,
          id: surfaceId,
          revision: String(revision),
        },
        throwOnError: true,
      });
      return data.content;
    },
    staleTime: Infinity,
  });
}

/**
 * Write a saved version back as the document's current state. The server
 * saves the state it replaces first, so a restore can itself be undone.
 */
export async function restoreDocumentRevision(
  assistantId: string,
  surfaceId: string,
  revision: number,
): Promise<RestoredDocument> {
  const { data } = await documentsByIdRevisionsByRevisionRestorePost({
    path: {
      assistant_id: assistantId,
      id: surfaceId,
      revision: String(revision),
    },
    throwOnError: true,
  });
  return data;
}
