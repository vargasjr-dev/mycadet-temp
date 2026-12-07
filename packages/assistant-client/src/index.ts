/**
 * @mycadet/assistant-client
 *
 * Shared gateway-to-assistant-runtime client helpers. This package provides
 * reusable transport primitives for HTTP proxy forwarding and WebSocket
 * upstream construction without coupling to gateway auth internals or
 * runtime application logic.
 */

export {
  stripHopByHop,
  buildUpstreamUrl,
  prepareUpstreamHeaders,
  CLIENT_CLOSED_REQUEST_STATUS,
  createTimeoutController,
  isTimeoutError,
  isConnectionError,
  forwardedIdentityHeaders,
  GATEWAY_INGRESS_IDENTITY,
  GATEWAY_SERVICE_IDENTITY,
  type ForwardedIdentity,
} from "./http-client.js";

export {
  proxyForward,
  proxyForwardToResponse,
  type ProxyForwardOptions,
  type ProxyForwardResult,
} from "./proxy-forward.js";

export {
  httpToWs,
  buildWsUpstreamUrl,
  type WsUpstreamOptions,
  type WsUpstreamResult,
} from "./websocket-upstream.js";
