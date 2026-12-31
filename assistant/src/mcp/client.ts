import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  Tool as SdkTool,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";

import type {
  McpServerSource,
  McpTransport,
  ResolvedMcpServerConfig,
} from "../config/schemas/mcp.js";
import { getLogger } from "../util/logger.js";
import { isObjectRecord } from "../util/object.js";
import {
  resolveMcpOAuthCredentialTarget,
  workspaceMcpOAuthCredentialTarget,
} from "./credential-target.js";
import { getMcpHeaders } from "./mcp-header-store.js";
import { hasMcpOAuthTokens, McpOAuthProvider } from "./mcp-oauth-provider.js";

const log = getLogger("mcp-client");

const CONNECT_TIMEOUT_MS = 30_000;

/** Collapses a burst of "tool list changed" notices into one re-read. */
const TOOL_LIST_CHANGE_DEBOUNCE_MS = 500;

/**
 * Behavioral hints a server may attach to a tool (MCP `ToolAnnotations`).
 * Self-reported by the server, so consumers treat them as hints rather than
 * guarantees.
 */
export type McpToolAnnotations = ToolAnnotations;

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

/** An image a tool returned, as sent by the server: not yet validated. */
export interface McpImage {
  /** Base64-encoded bytes. */
  data: string;
  mimeType: string;
}

export interface McpCallResult {
  content: string;
  isError: boolean;
  images?: McpImage[];
}

/**
 * The server no longer knows this client's session, typically because it
 * restarted. It refused the request without running it, so the call is safe to
 * repeat on a new session.
 */
export class McpSessionExpiredError extends Error {
  constructor(serverId: string, options?: ErrorOptions) {
    super(`MCP server "${serverId}" ended the session`, options);
    this.name = "McpSessionExpiredError";
  }
}

export class McpClient {
  readonly serverId: string;
  /**
   * Where this server was declared. Workspace servers use their public id for
   * OAuth and static-header identity. Plugin servers use their declaring owner,
   * original key, and endpoint for OAuth and never read workspace headers.
   */
  readonly source: McpServerSource;
  private readonly serverConfig: ResolvedMcpServerConfig | null;
  protected client: Client;
  private transport:
    | StdioClientTransport
    | SSEClientTransport
    | StreamableHTTPClientTransport
    | null = null;
  private connected = false;
  protected oauthProvider: McpOAuthProvider | null = null;
  private callsInFlight = 0;
  private _lastError: Error | null = null;

  /** The last connection error, if any. Null when connected or not yet attempted. */
  get lastError(): Error | null {
    return this._lastError;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  constructor(
    serverId: string,
    sourceOrConfig: McpServerSource | ResolvedMcpServerConfig = "workspace",
    private readonly onUnexpectedClose?: () => void,
    onToolListChanged?: () => void,
  ) {
    this.serverId = serverId;
    this.source =
      typeof sourceOrConfig === "string"
        ? sourceOrConfig
        : sourceOrConfig.source;
    this.serverConfig =
      typeof sourceOrConfig === "string" ? null : sourceOrConfig;
    this.client = new Client(
      { name: "mycadet", version: "1.0.0" },
      onToolListChanged && {
        listChanged: {
          tools: {
            // The SDK's own refresh reads one page; `listTools` reads them all.
            autoRefresh: false,
            debounceMs: TOOL_LIST_CHANGE_DEBOUNCE_MS,
            onChanged: onToolListChanged,
          },
        },
      },
    );

    // Prevent SDK-internal transport errors (e.g. SSE reconnection auth
    // failures) from surfacing as unhandled rejections that crash the daemon
    // via the global unhandledRejection → shutdown handler.
    this.client.onerror = (error) => {
      log.warn(
        { serverId: this.serverId, err: error },
        "MCP SDK transport error (non-fatal)",
      );
    };
    this.client.onclose = () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.transport = null;
      if (wasConnected) {
        this.onUnexpectedClose?.();
      }
    };
  }

  async connect(transportConfig: McpTransport): Promise<void> {
    if (this.connected) {
      return;
    }

    const isHttpTransport =
      transportConfig.type === "sse" ||
      transportConfig.type === "streamable-http";
    const credentialTarget = this.resolveCredentialTarget(transportConfig);
    this.oauthProvider = null;

    // For HTTP transports, only attach an OAuth provider if cached tokens
    // exist. This avoids triggering client registration during daemon
    // startup. If no tokens, try without auth: if the server requires it,
    // skip silently.
    if (isHttpTransport && credentialTarget) {
      if (await hasMcpOAuthTokens(credentialTarget)) {
        this.oauthProvider = new McpOAuthProvider(
          this.serverId,
          transportConfig.url,
          /* interactive */ false,
          { credentialTarget },
        );
      }
    }

    // Resolve static auth headers from credential store, falling back to
    // any legacy headers in the transport config for backward compatibility.
    let effectiveConfig = transportConfig;
    if (isHttpTransport && this.source === "workspace") {
      const storedHeaders = await getMcpHeaders(this.serverId);
      if (storedHeaders) {
        effectiveConfig = {
          ...transportConfig,
          headers: { ...transportConfig.headers, ...storedHeaders },
        };
      }
    }

    log.info({ serverId: this.serverId }, "Connecting to MCP server");
    this.transport = this.createTransport(effectiveConfig);

    try {
      await Promise.race([
        this.client.connect(this.transport),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `MCP server "${this.serverId}" connection timed out after ${CONNECT_TIMEOUT_MS}ms`,
                ),
              ),
            CONNECT_TIMEOUT_MS,
          ),
        ),
      ]);
    } catch (err) {
      try {
        await this.client.close();
      } catch {
        /* ignore cleanup errors */
      }
      this.transport = null;

      if (isHttpTransport && isAuthRelatedError(err)) {
        // Auth-related — user can run `assistant mcp auth <name>` to authenticate.
        log.info(
          { serverId: this.serverId, err },
          "MCP server requires authentication",
        );
        return;
      }

      // Non-auth error (DNS, TLS, timeout, etc.) — log but never propagate
      // an MCP connection failure to the caller.  The daemon must keep
      // running even when individual MCP servers are unreachable.
      this._lastError = err instanceof Error ? err : new Error(String(err));
      log.error(
        { serverId: this.serverId, err },
        "MCP server connection failed",
      );
      return;
    }

    if (this.transport === null) {
      this._lastError = new Error(
        `MCP server "${this.serverId}" closed during initialization`,
      );
      return;
    }

    this.connected = true;
    log.info({ serverId: this.serverId }, "MCP client connected");
  }

  private resolveCredentialTarget(
    transport: McpTransport,
  ): ReturnType<typeof resolveMcpOAuthCredentialTarget> {
    if (this.source === "workspace") {
      return transport.type === "stdio"
        ? null
        : workspaceMcpOAuthCredentialTarget(this.serverId);
    }
    if (!this.serverConfig) {
      return null;
    }
    return resolveMcpOAuthCredentialTarget(this.serverId, {
      ...this.serverConfig,
      transport,
    });
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (!this.connected) {
      throw new Error(`MCP client "${this.serverId}" is not connected`);
    }

    const result = await this.listAllTools(
      AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    );
    return result.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));
  }

  private async listAllTools(signal: AbortSignal): Promise<SdkTool[]> {
    const tools: SdkTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.client.listTools(
        cursor ? { cursor } : undefined,
        { signal },
      );
      tools.push(...page.tools);
      cursor = page.nextCursor;
      // A server that hands back a cursor it already gave would loop forever.
      if (cursor !== undefined && seenCursors.has(cursor)) {
        log.warn(
          { serverId: this.serverId },
          "MCP server repeated a tool list cursor; stopping there",
        );
        break;
      }
      if (cursor !== undefined) {
        seenCursors.add(cursor);
      }
    } while (cursor);
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    if (!this.connected) {
      throw new Error(`MCP client "${this.serverId}" is not connected`);
    }

    const result = await this.sendToolCall(name, args, signal);
    const isError = result.isError === true;

    const textParts: string[] = [];
    const images: McpImage[] = [];
    if (Array.isArray(result.content)) {
      for (const block of result.content) {
        const part = readContentBlock(block);
        if (typeof part === "string") {
          textParts.push(part);
        } else if (part) {
          images.push(part);
        }
      }
    }

    // Structured content replaces the text, which repeats it. Images do not
    // appear in it, so they are kept either way.
    const text =
      result.structuredContent !== undefined
        ? JSON.stringify(result.structuredContent)
        : textParts.join("\n");

    return {
      content:
        text ||
        (isError ? "Tool execution failed" : "Tool executed successfully"),
      isError,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  private async sendToolCall(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    // Only a request sent with a session ID can be refused as expired.
    // A stateless endpoint may return 404 for other reasons.
    const hasSession =
      this.transport instanceof StreamableHTTPClientTransport &&
      Boolean(this.transport.sessionId);
    this.callsInFlight += 1;
    try {
      return await this.client.callTool(
        { name, arguments: args },
        undefined,
        signal ? { signal } : undefined,
      );
    } catch (err) {
      if (
        !hasSession ||
        !(err instanceof StreamableHTTPError) ||
        err.code !== 404
      ) {
        throw err;
      }
      if (this.connected) {
        this.connected = false;
        this.onUnexpectedClose?.();
      }
      throw new McpSessionExpiredError(this.serverId, { cause: err });
    } finally {
      this.callsInFlight -= 1;
      // Closing fails every call in flight, so after an expired session the
      // last one closes: the others need their own refusal to be repeatable.
      if (!this.connected && this.callsInFlight === 0) {
        await this.client.close().catch(() => {});
      }
    }
  }

  async disconnect(): Promise<void> {
    if (!this.connected) {
      return;
    }

    this.connected = false;
    try {
      await this.client.close();
    } catch (err) {
      log.warn({ err, serverId: this.serverId }, "Error closing MCP client");
    }
    this.transport = null;
    log.info({ serverId: this.serverId }, "MCP client disconnected");
  }

  protected createTransport(
    config: McpTransport,
  ): StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport {
    switch (config.type) {
      case "stdio":
        return new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: config.env
            ? Object.fromEntries(
                Object.entries({ ...process.env, ...config.env }).filter(
                  (entry): entry is [string, string] =>
                    typeof entry[1] === "string",
                ),
              )
            : undefined,
        });
      case "sse":
        return new SSEClientTransport(new URL(config.url), {
          authProvider: this.oauthProvider ?? undefined,
          requestInit: config.headers ? { headers: config.headers } : undefined,
        });
      case "streamable-http":
        return new StreamableHTTPClientTransport(new URL(config.url), {
          authProvider: this.oauthProvider ?? undefined,
          requestInit: config.headers ? { headers: config.headers } : undefined,
        });
    }
  }
}

/**
 * Read one content block as text or an image. Other binary content is named
 * rather than included: the model cannot read base64, and it is billed for it.
 */
function readContentBlock(block: unknown): string | McpImage | undefined {
  if (!isObjectRecord(block)) {
    return undefined;
  }
  if (block.type === "text") {
    return String(block.text);
  }
  if (block.type === "resource" && isObjectRecord(block.resource)) {
    const { text, blob, mimeType, uri } = block.resource;
    if (typeof text === "string") {
      return text;
    }
    return typeof blob === "string"
      ? readBinary(blob, mimeType, String(uri))
      : JSON.stringify(block.resource);
  }
  if (
    (block.type === "image" || block.type === "audio") &&
    typeof block.data === "string"
  ) {
    return readBinary(block.data, block.mimeType, block.type);
  }
  return `[${String(block.type)} content: ${JSON.stringify(block)}]`;
}

function readBinary(
  data: string,
  mimeType: unknown,
  label: string,
): string | McpImage {
  const type = typeof mimeType === "string" ? mimeType : "unknown type";
  if (type.startsWith("image/")) {
    return { data, mimeType: type };
  }
  const sizeKb = Math.ceil((data.length * 3) / 4 / 1024);
  return `[${label}: ${type}, ${sizeKb} KB, not shown]`;
}

/**
 * Returns true when `err` looks like an authentication / authorization failure
 * from the MCP SDK or the remote server.  Used to distinguish "needs auth"
 * from genuine transport failures so we can log guidance instead of crashing.
 */
function isAuthRelatedError(err: unknown): boolean {
  if (err instanceof UnauthorizedError) {
    return true;
  }

  if (
    err instanceof Error &&
    /\b(401|403|unauthorized|forbidden|authorizationCode is required|prepareTokenRequest)\b/i.test(
      err.message,
    )
  ) {
    return true;
  }

  if (
    err != null &&
    typeof err === "object" &&
    "code" in err &&
    (err.code === 401 || err.code === 403)
  ) {
    return true;
  }

  return false;
}
