/**
 * Transport-agnostic routes for watcher CRUD operations.
 */

import { z } from "zod";

import {
  getWatcherProvider,
  listWatcherProviders,
} from "../../watcher/provider-registry.js";
import {
  createWatcher,
  deleteWatcher,
  getWatcher,
  listWatcherEvents,
  listWatchers,
  updateWatcher,
} from "../../watcher/watcher-store.js";
import { ACTOR_PRINCIPALS, LOCAL_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import { parseBody } from "./parse-body.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

// ── Param schemas ─────────────────────────────────────────────────────

const WatcherCreateParams = z.object({
  name: z.string().min(1),
  provider: z.string().min(1),
  action_prompt: z.string().min(1),
  poll_interval_ms: z.number().int().min(15000).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  credential_service: z.string().optional(),
});

const WatcherListParams = z.object({
  watcher_id: z.string().optional(),
  enabled_only: z.boolean().optional().default(false),
});

const WatcherUpdateParams = z.object({
  watcher_id: z.string().min(1),
  name: z.string().optional(),
  action_prompt: z.string().optional(),
  poll_interval_ms: z.number().int().min(15000).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const WatcherDeleteParams = z.object({
  watcher_id: z.string().min(1),
});

const WatcherDigestParams = z.object({
  watcher_id: z.string().optional(),
  hours: z.number().positive().optional().default(24),
  limit: z.number().int().positive().optional().default(50),
});

// ── Response schemas ──────────────────────────────────────────────────

const WatcherResponse = z.object({}).passthrough();

const WatcherSchema = z.object({
  id: z.string(),
  name: z.string(),
  providerId: z.string(),
  enabled: z.boolean(),
  pollIntervalMs: z.number(),
  actionPrompt: z.string(),
  lastError: z.string().nullable(),
  lastPollAt: z.number().nullable(),
  nextPollAt: z.number(),
});

const WatcherEventSchema = z.object({
  id: z.string(),
  summary: z.string(),
  disposition: z
    .string()
    .describe("pending, silent (processed), notify, escalate or error"),
  llmAction: z
    .string()
    .nullable()
    .describe("What was done with the event, or why processing it failed"),
  attempts: z.number().describe("Runs that failed to process the event"),
  retryAt: z
    .number()
    .nullable()
    .describe("When a pending event is tried again, after a failed run"),
  createdAt: z.number(),
});

const WatcherListResponse = z.union([
  z.array(WatcherSchema),
  z.object({ watcher: WatcherSchema, events: z.array(WatcherEventSchema) }),
]);

// Store rows are already typed. The local CLI uses the complete records.
// For app callers Zod strips fields outside the public schema, including
// provider configuration, sync cursors and raw event payloads.
function watcherResponse<T>(
  headers: RouteHandlerArgs["headers"],
  appSchema: z.ZodType<T>,
  records: T,
): T {
  if (headers?.["x-cadet-principal-type"] === "local") {
    return records;
  }
  return appSchema.parse(records);
}

// ── Handlers ──────────────────────────────────────────────────────────

export function handleWatcherCreate({ body = {} }: RouteHandlerArgs) {
  const {
    name,
    provider: providerId,
    action_prompt: actionPrompt,
    poll_interval_ms: pollIntervalMs,
    config,
    credential_service: credentialServiceOverride,
  } = parseBody(WatcherCreateParams, body);

  const provider = getWatcherProvider(providerId);
  if (!provider) {
    const available =
      listWatcherProviders()
        .map((p) => p.id)
        .join(", ") || "none";
    throw new BadRequestError(
      `Unknown provider "${providerId}". Available: ${available}`,
    );
  }

  const credentialService =
    credentialServiceOverride ?? provider.requiredCredentialService;

  return createWatcher({
    name,
    providerId,
    actionPrompt,
    credentialService,
    pollIntervalMs,
    configJson: config ? JSON.stringify(config) : null,
  });
}

export function handleWatcherList({ body = {}, headers }: RouteHandlerArgs) {
  const { watcher_id: watcherId, enabled_only: enabledOnly } = parseBody(
    WatcherListParams,
    body,
  );

  if (watcherId) {
    const watcher = getWatcher(watcherId);
    if (!watcher) {
      throw new NotFoundError(`Watcher not found: ${watcherId}`);
    }
    const events = listWatcherEvents({ watcherId, limit: 10 });
    return watcherResponse(headers, WatcherListResponse, { watcher, events });
  }

  return watcherResponse(
    headers,
    WatcherListResponse,
    listWatchers({ enabledOnly }),
  );
}

export function handleWatcherUpdate({ body = {}, headers }: RouteHandlerArgs) {
  const {
    watcher_id: watcherId,
    name,
    action_prompt: actionPrompt,
    poll_interval_ms: pollIntervalMs,
    enabled,
    config,
  } = parseBody(WatcherUpdateParams, body);

  const updates: {
    name?: string;
    actionPrompt?: string;
    pollIntervalMs?: number;
    enabled?: boolean;
    configJson?: string | null;
  } = {};

  if (name !== undefined) {
    updates.name = name;
  }
  if (actionPrompt !== undefined) {
    updates.actionPrompt = actionPrompt;
  }
  if (pollIntervalMs !== undefined) {
    updates.pollIntervalMs = pollIntervalMs;
  }
  if (enabled !== undefined) {
    updates.enabled = enabled;
  }
  if (config !== undefined) {
    updates.configJson = JSON.stringify(config);
  }

  if (Object.keys(updates).length === 0) {
    throw new BadRequestError(
      "No updates provided. Specify at least one field to update.",
    );
  }

  const watcher = updateWatcher(watcherId, updates);
  if (!watcher) {
    throw new NotFoundError(`Watcher not found: ${watcherId}`);
  }

  return watcherResponse(headers, WatcherSchema, watcher);
}

export function handleWatcherDelete({ body = {} }: RouteHandlerArgs) {
  const { watcher_id: watcherId } = parseBody(WatcherDeleteParams, body);

  const watcher = getWatcher(watcherId);
  if (!watcher) {
    throw new NotFoundError(`Watcher not found: ${watcherId}`);
  }

  deleteWatcher(watcherId);

  const provider = getWatcherProvider(watcher.providerId);
  provider?.cleanup?.(watcherId);

  return { deleted: true, name: watcher.name };
}

export function handleWatcherDigest({ body = {} }: RouteHandlerArgs) {
  const {
    watcher_id: watcherId,
    hours,
    limit,
  } = parseBody(WatcherDigestParams, body);

  const since = Date.now() - hours * 3_600_000;
  const events = listWatcherEvents({ watcherId, limit, since });

  const allWatchers = listWatchers();
  const watcherNames: Record<string, string> = {};
  for (const w of allWatchers) {
    watcherNames[w.id] = w.name;
  }

  return { events, watcherNames };
}

// ── Route definitions ─────────────────────────────────────────────────

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "watcher_create",
    endpoint: "watchers/create",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleWatcherCreate,
    summary: "Create a watcher",
    description: "Create a new watcher with a provider and action prompt.",
    tags: ["watchers"],
    requestBody: WatcherCreateParams,
    responseBody: WatcherResponse,
  },
  {
    operationId: "watcher_list",
    endpoint: "watchers/list",
    method: "POST",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleWatcherList,
    summary: "List watchers",
    description:
      "List all watchers, or get details for a specific watcher by ID.",
    tags: ["watchers"],
    requestBody: WatcherListParams,
    responseBody: WatcherListResponse,
  },
  {
    operationId: "watcher_update",
    endpoint: "watchers/update",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    handler: handleWatcherUpdate,
    summary: "Update a watcher",
    description: "Update an existing watcher's configuration.",
    tags: ["watchers"],
    requestBody: WatcherUpdateParams,
    responseBody: WatcherSchema,
  },
  {
    operationId: "watcher_delete",
    endpoint: "watchers/delete",
    method: "POST",
    policy: {
      requiredScopes: ["settings.write"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleWatcherDelete,
    summary: "Delete a watcher",
    description: "Delete a watcher by ID.",
    tags: ["watchers"],
    requestBody: WatcherDeleteParams,
    responseBody: WatcherResponse,
  },
  {
    operationId: "watcher_digest",
    endpoint: "watchers/digest",
    method: "POST",
    policy: {
      requiredScopes: ["settings.read"],
      allowedPrincipalTypes: LOCAL_PRINCIPALS,
    },
    handler: handleWatcherDigest,
    summary: "Get watcher event digest",
    description:
      "Get recent watcher events, optionally filtered by watcher ID.",
    tags: ["watchers"],
    requestBody: WatcherDigestParams,
    responseBody: WatcherResponse,
  },
];
