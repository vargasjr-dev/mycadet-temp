import type { StopTask } from "@mycadet/shared/lifecycle";
import type { Server, ServerWebSocket } from "bun";

import {
  activeMediaStreamSessions,
  MediaStreamCallSession,
} from "../calls/media-stream-server.js";
import { getRuntimeHttpPort, RUNTIME_HTTP_ADDRESS } from "../config/env.js";
import { getConfig } from "../config/loader.js";
import {
  isDbMigrationGateBypassed,
  isShuttingDown,
} from "../daemon/daemon-readiness.js";
import { makeAddrInUseError } from "../daemon/startup-error.js";
import {
  DESKTOP_CLOSE,
  destroyDesktopSessionManager,
} from "../desktop/desktop-session-manager.js";
import { DesktopStreamBridge } from "../desktop/desktop-stream-bridge.js";
import { isVirtualDesktopEnabled } from "../desktop/virtual-desktop-feature.js";
import {
  createLiveVoiceConnection,
  type LiveVoiceConnection,
} from "../live-voice/live-voice-connection.js";
import { resolveStreamingTranscriber } from "../providers/speech-to-text/resolve.js";
import { sttCatalogKeyForRole } from "../stt/roles.js";
import {
  activeSttStreamSessions,
  SttStreamSession,
} from "../stt/stt-stream-session.js";
import { getErrorCode } from "../util/error-details.js";
import { getLogger } from "../util/logger.js";
import {
  authenticateRequest,
  buildAuthContextFromForwardedIdentity,
} from "./auth/middleware.js";
import { httpError } from "./http-errors.js";
import { dispatchRoute, matchRoute } from "./http-router.js";
import {
  isPrivateNetworkOrigin,
  isPrivateNetworkPeer,
} from "./middleware/auth.js";
import { withRequestLogging } from "./middleware/request-logger.js";
import {
  dbMigrationUnavailableResponse,
  handleHealth,
  handleReadyz,
} from "./routes/identity-routes.js";
import type {
  AllWebSocketData,
  WebSocketRoute,
} from "./routes/websocket-routes.js";

const log = getLogger("runtime-http");

const MAX_REQUEST_BODY_BYTES = 512 * 1024 * 1024;

function dbMigrationUnavailableForEndpoint(endpoint: string): Response | null {
  if (isDbMigrationGateBypassed(endpoint)) {
    return null;
  }
  return dbMigrationUnavailableResponse();
}

function dbMigrationUnavailableForPath(path: string): Response | null {
  if (path.startsWith("/v1/")) {
    const endpoint = path.slice("/v1/".length).replace(/\/$/, "");
    return dbMigrationUnavailableForEndpoint(endpoint);
  }

  return dbMigrationUnavailableResponse();
}

function virtualDesktopEnabled(): boolean {
  try {
    return isVirtualDesktopEnabled();
  } catch (err) {
    log.warn({ err }, "Failed to check desktop stream gate");
    return false;
  }
}

export class RuntimeHttpServer {
  private server: Server<AllWebSocketData> | null = null;

  /**
   * Live voice handlers, one per open `/v1/live-voice` socket, keyed by the
   * socket. The server owns this registry (mirroring the media-stream / STT
   * session maps) rather than parking the handler on `ws.data`; the manager's
   * single-active-session lock still bounds how many can hold a session.
   */
  private readonly liveVoiceConnections = new Map<
    ServerWebSocket<AllWebSocketData>,
    LiveVoiceConnection
  >();

  async start(): Promise<StopTask | void> {
    const port = getRuntimeHttpPort();
    log.info({ port }, "Assistant startup: starting runtime HTTP server");
    try {
      this.listen(port);
      return () => this.stop();
    } catch (err) {
      if (getErrorCode(err) === "EADDRINUSE") {
        log.error(
          { err, port },
          "Runtime HTTP port already in use, aborting startup because the Assistant needs HTTP",
        );
        throw makeAddrInUseError(
          `Runtime HTTP port ${RUNTIME_HTTP_ADDRESS}:${port} is already in use by another process. Stop it, or set RUNTIME_HTTP_PORT to a free port.`,
          err,
        );
      }
      log.warn(
        { err, port },
        "Failed to start runtime HTTP server, continuing without it",
      );
    }
  }

  private listen(port: number): void {
    this.server = Bun.serve<AllWebSocketData>({
      port,
      hostname: RUNTIME_HTTP_ADDRESS,
      idleTimeout: 0,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      fetch: this.handleRequest.bind(this),
      websocket: {
        open: (ws) => {
          const data = ws.data;
          if (data.wsType === "media-stream") {
            const msData = data;
            log.info(
              { callSessionId: msData.callSessionId },
              "Media-stream WebSocket opened",
            );
            const session = new MediaStreamCallSession(
              ws,
              msData.callSessionId,
            );
            activeMediaStreamSessions.set(msData.callSessionId, session);
            // Bind the session instance to the websocket so the close
            // handler tears down *this* session, not a replacement that
            // a reconnect may have inserted under the same callSessionId.
            msData.session = session;
            return;
          }
          if (data.wsType === "stt-stream") {
            const sttData = data;

            // The runtime is config-authoritative: always resolve the
            // provider from config regardless of what the client/gateway
            // requested. Dictation's own role selects it, matching the dial
            // below, so the session's label, its failure copy and the
            // mismatch telemetry all name the provider this socket actually
            // reaches.
            //
            // getConfig() can throw (e.g. after invalidateConfigCache()
            // when config.json is temporarily invalid). Wrap in try/catch
            // so the session still starts normally: resolveStreamingTranscriber
            // reads config inside SttStreamSession.start()'s own guarded path.
            let configuredProvider: string | undefined;
            try {
              configuredProvider = sttCatalogKeyForRole(
                getConfig().services.stt,
                "dictation",
              );

              // Mismatch telemetry: when the optional requested provider
              // disagrees with the configured provider, log a warning so
              // operators can detect stale client builds.
              if (sttData.provider && sttData.provider !== configuredProvider) {
                log.warn(
                  {
                    requestedProvider: sttData.provider,
                    configuredProvider,
                    sessionId: sttData.sessionId,
                  },
                  "STT stream provider mismatch — requested provider differs from configured provider; using configured provider",
                );
              }
            } catch (err) {
              log.warn(
                {
                  error: err instanceof Error ? err.message : String(err),
                  sessionId: sttData.sessionId,
                },
                "Failed to read config for STT provider mismatch telemetry — proceeding without mismatch check",
              );
            }

            // Fall back to the requested provider (or "unknown") when
            // config reading failed, so the session constructor still
            // gets a usable label for logging/error messages.
            const effectiveProvider =
              configuredProvider ?? sttData.provider ?? "unknown";

            log.info(
              {
                requestedProvider: sttData.provider ?? "(none)",
                configuredProvider: effectiveProvider,
                mimeType: sttData.mimeType,
                sessionId: sttData.sessionId,
              },
              "STT stream WebSocket opened",
            );
            const session = new SttStreamSession(
              ws,
              effectiveProvider,
              sttData.mimeType,
              { sampleRate: sttData.sampleRate },
            );
            sttData.session = session;
            activeSttStreamSessions.set(sttData.sessionId, session);

            // Start the session asynchronously — resolves the streaming
            // transcriber and sends a `ready` event on success.
            void session.start(() =>
              resolveStreamingTranscriber({
                role: "dictation",
                sampleRate: sttData.sampleRate,
              }),
            );
            return;
          }
          if (data.wsType === "live-voice") {
            this.liveVoiceConnections.set(
              ws,
              createLiveVoiceConnection({
                send: (frame) => {
                  ws.send(JSON.stringify(frame));
                },
                ...(data.guardianPrincipalId
                  ? {
                      guardianPrincipalId: data.guardianPrincipalId,
                    }
                  : {}),
                // Lets the Assistant hang up on a client that stopped answering.
                // A normal close (not a retryable one) so the client ends the
                // call rather than reconnecting into a session that is gone.
                close: () => {
                  ws.close(1000, "Live voice session released");
                },
              }),
            );
            log.info("Live voice WebSocket opened");
            return;
          }
          if (data.wsType === "desktop-stream") {
            log.info("Desktop stream WebSocket opened");
            if (!virtualDesktopEnabled()) {
              ws.close(
                DESKTOP_CLOSE.unavailable,
                "Virtual desktop is available only on enabled cloud-hosted assistants",
              );
              return;
            }
            const bridge = new DesktopStreamBridge(ws, {
              isEnabled: virtualDesktopEnabled,
            });
            data.bridge = bridge;
            void bridge.start();
            return;
          }
          log.warn("WebSocket opened with unknown data type — closing");
          ws.close(1008, "Unknown WebSocket type");
        },
        message: (ws, message) => {
          const data = ws.data;
          if (data.wsType === "media-stream") {
            const raw =
              typeof message === "string"
                ? message
                : new TextDecoder().decode(message);
            data.session?.handleMessage(raw);
            return;
          }
          if (data.wsType === "stt-stream") {
            const session = data.session;
            if (!session) {
              return;
            }

            if (typeof message === "string") {
              session.handleMessage(message);
            } else {
              // Binary frame — raw audio bytes.
              const buffer =
                message instanceof ArrayBuffer
                  ? Buffer.from(new Uint8Array(message))
                  : Buffer.from(message);
              session.handleBinaryAudio(buffer);
            }
            return;
          }
          if (data.wsType === "live-voice") {
            const connection = this.liveVoiceConnections.get(ws);
            void connection?.handleMessage(message);
            return;
          }
          if (data.wsType === "desktop-stream") {
            data.bridge?.handleClientFrame(message);
            return;
          }
          log.warn("WebSocket message on unknown data type — closing");
          ws.close(1008, "Unknown WebSocket type");
        },
        close: (ws, code, reason) => {
          const data = ws.data;
          if (data.wsType === "media-stream") {
            const msData = data;
            log.info(
              {
                callSessionId: msData.callSessionId,
                code,
                reason: reason?.toString(),
              },
              "Media-stream WebSocket closed",
            );
            // Use the session bound at open time so we tear down the
            // exact session that owns *this* socket, not a replacement
            // that a reconnect may have inserted under the same key.
            const msSession = msData.session;
            if (msSession) {
              msSession.handleTransportClosed(code, reason?.toString());
              msSession.destroy();
              // Only delete from the map if *our* session is still the
              // registered one — a reconnect may have already replaced it.
              if (
                activeMediaStreamSessions.get(msData.callSessionId) ===
                msSession
              ) {
                activeMediaStreamSessions.delete(msData.callSessionId);
              }
            }
            return;
          }
          if (data.wsType === "stt-stream") {
            const sttData = data;
            log.info(
              {
                provider: sttData.provider,
                sessionId: sttData.sessionId,
                code,
                reason: reason?.toString(),
              },
              "STT stream WebSocket closed",
            );
            const session = sttData.session;
            if (session) {
              session.handleClose(code, reason?.toString());
              // Only delete from the map if our session is still the
              // registered one — avoids races with reconnects.
              if (activeSttStreamSessions.get(sttData.sessionId) === session) {
                activeSttStreamSessions.delete(sttData.sessionId);
              }
            }
            return;
          }
          if (data.wsType === "live-voice") {
            const connection = this.liveVoiceConnections.get(ws);
            this.liveVoiceConnections.delete(ws);
            log.info(
              {
                sessionId: connection?.sessionId,
                code,
                reason: reason?.toString(),
              },
              "Live voice WebSocket closed",
            );
            connection?.release();
            return;
          }
          if (data.wsType === "desktop-stream") {
            log.info(
              { code, reason: reason?.toString() },
              "Desktop stream WebSocket closed",
            );
            data.bridge?.handleClose();
            return;
          }
          log.warn(
            { code, reason: reason?.toString() },
            "WebSocket with unknown data type closed",
          );
        },
      },
    });

    log.info(
      {
        port: this.server.port,
        hostname: RUNTIME_HTTP_ADDRESS,
      },
      "Runtime HTTP server listening",
    );
  }

  async stop(): Promise<void> {
    // Deterministic teardown of active STT streaming sessions before
    // stopping the HTTP server so provider sessions are cleaned up
    // and clients receive proper close frames.
    for (const [sessionId, session] of activeSttStreamSessions) {
      session.destroy();
      activeSttStreamSessions.delete(sessionId);
    }

    // Bounded by the manager's kill grace, so shutdown never hangs on X.
    await destroyDesktopSessionManager();

    if (this.server) {
      this.server.stop(true);
      this.server = null;
      log.info("Runtime HTTP server stopped");
    }
  }

  async handleRequest(req: Request): Promise<Response> {
    if (isShuttingDown()) {
      return new Response("Assistant is shutting down", { status: 503 });
    }
    this.server?.timeout(req, 1800);
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/healthz" && req.method === "GET") {
      return handleHealth();
    }
    if (path === "/readyz" && req.method === "GET") {
      return handleReadyz();
    }

    const versioned = path.startsWith("/v1/");
    const endpoint = versioned ? path.slice("/v1/".length) : path.slice(1);
    const websocket =
      versioned &&
      !!this.server &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const match = matchRoute(req.method, endpoint, websocket);
    const meta =
      versioned && match && "route" in match && match.route.logging
        ? { counterKey: match.route.operationId, config: match.route.logging }
        : undefined;
    return withRequestLogging(
      req,
      () => this.routeRequest(req, url, match),
      meta,
    );
  }

  private async routeRequest(
    req: Request,
    url: URL,
    match: ReturnType<typeof matchRoute>,
  ): Promise<Response> {
    const path = url.pathname;
    const migrationResponse = dbMigrationUnavailableForPath(path);
    if (migrationResponse) {
      return migrationResponse;
    }

    if (match && "upgrade" in match) {
      return this.upgradeRuntimeStream(
        req,
        this.server!,
        match.upgrade,
        url.searchParams,
      );
    }

    // Matching also accepts unversioned paths and trailing slashes. Only
    // the canonical versioned URL may omit the forwarded identity.
    if (
      match?.route.isPublic &&
      path.startsWith("/v1/") &&
      !path.endsWith("/")
    ) {
      return dispatchRoute(match, req, url, null);
    }

    const authResult = authenticateRequest(req);
    if (!authResult.ok) {
      return authResult.response;
    }
    return dispatchRoute(match, req, url, authResult.context);
  }

  // Bun consumes the request on a successful upgrade. Only the gateway
  // may open these sockets, even when the caller has a valid actor identity.
  private upgradeRuntimeStream(
    req: Request,
    server: Server<AllWebSocketData>,
    route: WebSocketRoute,
    query: URLSearchParams,
  ): Response {
    if (!isPrivateNetworkPeer(server, req) || !isPrivateNetworkOrigin(req)) {
      return httpError(
        "FORBIDDEN",
        `Direct ${route.label} access disabled: only private network peers allowed`,
        403,
      );
    }
    const forwarded = buildAuthContextFromForwardedIdentity(req.headers);
    if (!forwarded.ok || forwarded.context.principalType !== "svc_gateway") {
      return httpError("UNAUTHORIZED", "Unauthorized", 401);
    }
    const data = route.upgrade(query);
    if (data instanceof Response) {
      return data;
    }
    if (!server.upgrade(req, { data })) {
      return new Response("WebSocket upgrade failed", { status: 500 });
    }
    return undefined!;
  }
}

export function startRuntimeHttpServer(): Promise<StopTask | void> {
  return new RuntimeHttpServer().start();
}
