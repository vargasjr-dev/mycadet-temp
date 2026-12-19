import { queryOptions } from "@tanstack/react-query";

import { workspaceTreeGet } from "@/generated/daemon/sdk.gen";
import type { WorkspaceTreeGetResponse } from "@/generated/daemon/types.gen";

/**
 * Cache-key prefix for every workspace directory listing. Mutations that
 * change the tree invalidate this prefix, which reaches all readers.
 */
export const WORKSPACE_TREE_QUERY_KEY = "assistantsWorkspaceTreeRetrieve";

export interface WorkspaceTreeQueryParams {
  assistantId: string;
  /** Workspace-relative directory; empty string lists the workspace root. */
  path?: string;
  showHidden?: boolean;
  includeDirSizes?: boolean;
  /**
   * The whole subtree in one response. Assistants that predate the
   * parameter answer with one level and no `truncated` field.
   */
  recursive?: boolean;
}

export function workspaceTreeQueryOptions({
  assistantId,
  path = "",
  showHidden = false,
  includeDirSizes = false,
  recursive = false,
}: WorkspaceTreeQueryParams) {
  return queryOptions<WorkspaceTreeGetResponse>({
    queryKey: [
      WORKSPACE_TREE_QUERY_KEY,
      assistantId,
      { path, showHidden, includeDirSizes, recursive },
    ],
    queryFn: async () => {
      const query: Record<string, string> = {};
      if (path) {
        query.path = path;
      }
      if (showHidden) {
        query.showHidden = "true";
      }
      if (includeDirSizes) {
        query.includeDirSizes = "true";
      }
      if (recursive) {
        query.recursive = "true";
      }
      const { data, error } = await workspaceTreeGet({
        path: { assistant_id: assistantId },
        query,
      });
      if (error) {
        throw error;
      }
      if (!data) {
        throw new Error("Failed to load workspace tree");
      }
      return data;
    },
  });
}
