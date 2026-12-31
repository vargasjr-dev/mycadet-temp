import { getConfig } from "../config/loader.js";
import type {
  ResolvedMcpConfig,
  ResolvedMcpServerConfig,
} from "../config/schemas/mcp.js";
import { publishMcpChanged } from "../runtime/sync/resource-sync-events.js";
import { getLogger } from "../util/logger.js";
import {
  McpClient,
  McpSessionExpiredError,
  type McpToolInfo,
} from "./client.js";
import {
  applyMcpToolCaps,
  resolveMcpGlobalMaxTools,
  truncatedServerIdsFromCaps,
} from "./tool-caps.js";

const log = getLogger("mcp-manager");

/**
 * Waits between attempts to bring back a server that failed or dropped. The
 * last one repeats for as long as the server stays down.
 */
const RECONNECT_DELAYS_MS = [1_000, 5_000, 30_000, 120_000, 300_000];

/**
 * How long a connection has to last before the waits start over. Without it, a
 * server that connects and then crashes would be restarted every second.
 */
const STABLE_CONNECTION_MS = 60_000;

/** Receives every server's tools, caps applied, when they change after start. */
type McpToolsListener = (servers: McpServerToolInfo[]) => void;

export interface McpServerToolInfo {
  serverId: string;
  serverConfig: ResolvedMcpServerConfig;
  tools: McpToolInfo[];
}

export interface McpStartResult {
  servers: McpServerToolInfo[];
  configuredServerCount: number;
  connectedServerCount: number;
  errorServerCount: number;
  needsAuthServerCount: number;
  discoveredToolCount: number;
  keptToolCount: number;
  droppedToolCount: number;
  truncatedServerIds: string[];
}

export type McpConnectionState =
  | "connecting"
  | "connected"
  | "needs-auth"
  | "error";

export class McpServerManager {
  private clients = new Map<string, McpClient>();
  private connectionStates = new Map<
    string,
    { source: ResolvedMcpServerConfig["source"]; state: McpConnectionState }
  >();
  private configs = new Map<string, ResolvedMcpServerConfig>();
  /** Last known tools per server. Kept while a server is down. */
  private discovered = new Map<string, McpToolInfo[]>();
  private connectedAt = new Map<string, number>();
  private failedAttempts = new Map<string, number>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnecting = new Map<string, Promise<void>>();
  private onToolsChanged: McpToolsListener | undefined;
  private starting = false;
  /** Bumped by `stop`, so work begun before it can tell it is out of date. */
  private generation = 0;

  constructor(private readonly reconnectDelaysMs = RECONNECT_DELAYS_MS) {}

  /**
   * Connect every configured server and return its tools. Servers that fail or
   * drop are retried in the background until `stop`; `onToolsChanged` hears
   * about any change to the tools after this returns.
   */
  async start(
    config: ResolvedMcpConfig,
    onToolsChanged?: McpToolsListener,
  ): Promise<McpStartResult> {
    const entries = Object.entries(config.servers);
    this.onToolsChanged = onToolsChanged;
    for (const [serverId, serverConfig] of entries) {
      this.configs.set(serverId, serverConfig);
    }
    log.info(
      { configuredServerCount: entries.length },
      "Starting configured MCP servers",
    );
    console.log(`[MCP] Starting ${entries.length} server(s)...`);

    this.starting = true;
    try {
      await Promise.all(
        entries.map(([serverId, serverConfig]) =>
          this.startOne(serverId, serverConfig),
        ),
      );
    } finally {
      this.starting = false;
    }
    for (const [serverId, { state }] of this.connectionStates) {
      if (state === "error") {
        this.scheduleReconnect(serverId);
      }
    }

    const { capped, servers: results } = this.selectTools();
    const errorServerCount = [...this.connectionStates.values()].filter(
      (entry) => entry.state === "error",
    ).length;
    const needsAuthServerCount = [...this.connectionStates.values()].filter(
      (entry) => entry.state === "needs-auth",
    ).length;

    const truncatedServerIds = truncatedServerIdsFromCaps(capped.decisions);

    if (capped.droppedToolCount > 0) {
      log.warn(
        {
          configuredServerCount: entries.length,
          connectedServerCount: results.length,
          errorServerCount,
          needsAuthServerCount,
          discoveredToolCount: capped.discoveredToolCount,
          keptToolCount: capped.keptToolCount,
          droppedToolCount: capped.droppedToolCount,
          globalCap: capped.globalCap,
          perServerCap: capped.perServerCap,
          truncatedServerIds,
          decisions: capped.decisions.filter(
            (decision) =>
              decision.droppedByPerServerCap > 0 ||
              decision.droppedByGlobalCap > 0,
          ),
        },
        "MCP tool caps dropped tools using fair per-server selection",
      );
    } else {
      log.info(
        {
          configuredServerCount: entries.length,
          connectedServerCount: results.length,
          errorServerCount,
          needsAuthServerCount,
          discoveredToolCount: capped.discoveredToolCount,
          keptToolCount: capped.keptToolCount,
          globalCap: capped.globalCap,
          perServerCap: capped.perServerCap,
        },
        "MCP servers connected",
      );
    }

    return {
      servers: results,
      configuredServerCount: entries.length,
      connectedServerCount: results.length,
      errorServerCount,
      needsAuthServerCount,
      discoveredToolCount: capped.discoveredToolCount,
      keptToolCount: capped.keptToolCount,
      droppedToolCount: capped.droppedToolCount,
      truncatedServerIds,
    };
  }

  /** Every server's known tools, with the per-server and global caps applied. */
  private selectTools() {
    const discovered = [...this.configs].flatMap(([serverId, serverConfig]) => {
      const tools = this.discovered.get(serverId);
      return tools ? [{ serverId, serverConfig, tools }] : [];
    });
    const capped = applyMcpToolCaps(discovered, {
      globalMax: resolveMcpGlobalMaxTools(getConfig().tools),
    });
    const keptByServer = new Map(
      capped.servers.map((server) => [server.serverId, server.tools]),
    );
    const servers: McpServerToolInfo[] = discovered.map((server) => ({
      ...server,
      tools: keptByServer.get(server.serverId) ?? [],
    }));
    return { capped, servers };
  }

  private async startOne(
    serverId: string,
    serverConfig: ResolvedMcpServerConfig,
  ): Promise<void> {
    const generation = this.generation;
    this.connectionStates.set(serverId, {
      source: serverConfig.source,
      state: "connecting",
    });
    try {
      console.log(
        `[MCP] Starting server "${serverId}" (transport: ${serverConfig.transport.type})`,
      );
      if (
        serverConfig.transport.type === "sse" ||
        serverConfig.transport.type === "streamable-http"
      ) {
        log.debug(
          { serverId },
          "HTTP transport: OAuth provider will be available if server requires authentication",
        );
      }
      const client = new McpClient(
        serverId,
        serverConfig,
        () => {
          if (this.clients.get(serverId) !== client) {
            return;
          }
          this.connectionStates.set(serverId, {
            source: serverConfig.source,
            state: "error",
          });
          publishMcpChanged();
          this.scheduleReconnect(serverId);
        },
        () => void this.refreshTools(serverId, client),
      );
      await client.connect(serverConfig.transport);
      if (generation !== this.generation) {
        await client.disconnect();
        return;
      }

      if (!client.isConnected) {
        this.connectionStates.set(serverId, {
          source: serverConfig.source,
          state: client.lastError ? "error" : "needs-auth",
        });
        return;
      }

      this.clients.set(serverId, client);

      const tools = await client.listTools();
      if (generation !== this.generation) {
        return;
      }
      if (!client.isConnected || this.clients.get(serverId) !== client) {
        this.clients.delete(serverId);
        this.connectionStates.set(serverId, {
          source: serverConfig.source,
          state: "error",
        });
        return;
      }
      log.info(
        { serverId, toolCount: tools.length },
        "MCP server tools discovered",
      );

      this.connectionStates.set(serverId, {
        source: serverConfig.source,
        state: "connected",
      });
      this.connectedAt.set(serverId, Date.now());
      this.discovered.set(serverId, tools);
    } catch (err) {
      if (generation !== this.generation) {
        return;
      }
      this.connectionStates.set(serverId, {
        source: serverConfig.source,
        state: "error",
      });
      console.error(`[MCP] Failed to connect to server "${serverId}":`, err);
      log.error({ err, serverId }, "Failed to connect to MCP server");
      const staleClient = this.clients.get(serverId);
      if (staleClient) {
        try {
          await staleClient.disconnect();
        } catch {
          /* ignore */
        }
        this.clients.delete(serverId);
      }
    }
  }

  /** Arm the next attempt for a server that is down. No-op if one is armed. */
  private scheduleReconnect(serverId: string): void {
    if (
      this.starting ||
      this.reconnecting.has(serverId) ||
      this.reconnectTimers.has(serverId)
    ) {
      return;
    }
    const connectedAt = this.connectedAt.get(serverId);
    if (
      connectedAt !== undefined &&
      Date.now() - connectedAt >= STABLE_CONNECTION_MS
    ) {
      this.failedAttempts.delete(serverId);
    }
    this.connectedAt.delete(serverId);

    const attempts = this.failedAttempts.get(serverId) ?? 0;
    this.failedAttempts.set(serverId, attempts + 1);
    const delayMs =
      this.reconnectDelaysMs[
        Math.min(attempts, this.reconnectDelaysMs.length - 1)
      ];
    log.info({ serverId, delayMs }, "MCP server is down; will reconnect");
    const timer = setTimeout(() => void this.reconnect(serverId), delayMs);
    // A pending attempt is no reason to keep the process alive.
    timer.unref();
    this.reconnectTimers.set(serverId, timer);
  }

  /** Reconnect a server now. Callers arriving meanwhile share the attempt. */
  private reconnect(serverId: string): Promise<void> {
    const existing = this.reconnecting.get(serverId);
    if (existing) {
      return existing;
    }
    const generation = this.generation;
    const attempt = this.replaceClient(serverId).finally(() => {
      if (generation !== this.generation) {
        return;
      }
      this.reconnecting.delete(serverId);
      if (this.connectionStates.get(serverId)?.state === "error") {
        this.scheduleReconnect(serverId);
      }
      publishMcpChanged();
    });
    this.reconnecting.set(serverId, attempt);
    return attempt;
  }

  private async replaceClient(serverId: string): Promise<void> {
    clearTimeout(this.reconnectTimers.get(serverId));
    this.reconnectTimers.delete(serverId);
    const serverConfig = this.configs.get(serverId);
    if (!serverConfig) {
      return;
    }
    const generation = this.generation;
    this.clients.delete(serverId);
    await this.startOne(serverId, serverConfig);
    if (
      generation === this.generation &&
      this.clients.get(serverId)?.isConnected
    ) {
      log.info({ serverId }, "MCP server reconnected");
      this.announceTools();
    }
  }

  /** Re-read the tools of a server that said its list changed. */
  private async refreshTools(
    serverId: string,
    client: McpClient,
  ): Promise<void> {
    try {
      const tools = await client.listTools();
      if (this.clients.get(serverId) !== client) {
        return;
      }
      this.discovered.set(serverId, tools);
      log.info({ serverId, toolCount: tools.length }, "MCP tool list changed");
      this.announceTools();
      publishMcpChanged();
    } catch (err) {
      log.warn({ err, serverId }, "Failed to re-read a changed MCP tool list");
    }
  }

  private announceTools(): void {
    // `start` returns whatever is known once every server has settled.
    if (this.starting) {
      return;
    }
    try {
      this.onToolsChanged?.(this.selectTools().servers);
    } catch (err) {
      log.error({ err }, "Failed to register changed MCP tools");
    }
  }

  async stop(): Promise<void> {
    this.generation += 1;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.reconnecting.clear();
    this.failedAttempts.clear();
    this.connectedAt.clear();
    this.discovered.clear();
    this.configs.clear();
    this.onToolsChanged = undefined;
    const disconnects = Array.from(this.clients.values()).map((client) =>
      client.disconnect().catch((err) => {
        log.warn(
          { err, serverId: client.serverId },
          "Error disconnecting MCP server",
        );
      }),
    );
    await Promise.all(disconnects);
    this.clients.clear();
    this.connectionStates.clear();
    log.info("All MCP servers disconnected");
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    if (!this.configs.has(serverId)) {
      throw new Error(`MCP server "${serverId}" not found`);
    }
    const generation = this.generation;
    // Nothing has been sent yet, so reconnecting first cannot run a tool twice.
    const client =
      this.connectedClient(serverId) ??
      (await this.clientAfterReconnect(serverId, signal));
    try {
      return await client.callTool(toolName, args, signal);
    } catch (err) {
      // A reload can reuse the same server ID for a different endpoint.
      if (
        generation !== this.generation ||
        !(err instanceof McpSessionExpiredError)
      ) {
        throw err;
      }
      const renewed = await this.clientAfterReconnect(serverId, signal);
      return renewed.callTool(toolName, args, signal);
    }
  }

  private connectedClient(serverId: string): McpClient | undefined {
    const client = this.clients.get(serverId);
    return client?.isConnected ? client : undefined;
  }

  private async clientAfterReconnect(
    serverId: string,
    signal?: AbortSignal,
  ): Promise<McpClient> {
    // Another caller may have brought it back already.
    if (!this.connectedClient(serverId)) {
      signal?.throwIfAborted();
      const generation = this.generation;
      await untilAborted(this.reconnect(serverId), signal);
      if (generation !== this.generation) {
        throw new Error(`MCP server "${serverId}" changed during reconnect`);
      }
    }
    const client = this.connectedClient(serverId);
    if (!client) {
      const needsAuth =
        this.connectionStates.get(serverId)?.state === "needs-auth";
      throw new Error(
        needsAuth
          ? `MCP server "${serverId}" needs to be signed in to again`
          : `MCP server "${serverId}" is down and could not be reconnected. It will be retried in the background.`,
      );
    }
    return client;
  }

  getClient(serverId: string): McpClient | undefined {
    return this.clients.get(serverId);
  }

  getServerState(
    serverId: string,
    source: ResolvedMcpServerConfig["source"],
  ): McpConnectionState | undefined {
    const entry = this.connectionStates.get(serverId);
    return entry?.source === source ? entry.state : undefined;
  }
}

/** Wait for `work`, but stop waiting (not working) once `signal` aborts. */
async function untilAborted(
  work: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    return work;
  }
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Singleton instance
let instance: McpServerManager | null = null;

export function getMcpServerManager(): McpServerManager {
  if (!instance) {
    instance = new McpServerManager();
  }
  return instance;
}

/**
 * Stop the MCP server manager singleton (disconnect all servers) if one was
 * created. No-op when no manager exists — e.g. no MCP servers were ever
 * configured — so shutdown callers don't need to gate on configuration. Acts on
 * the live singleton, so it also stops servers added at runtime via MCP reload.
 */
export async function stopMcpServerManager(): Promise<void> {
  if (!instance) {
    return;
  }
  await instance.stop();
}
