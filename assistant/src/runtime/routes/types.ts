/**
 * Transport-agnostic route definition served by both the HTTP and IPC servers.
 */

import type { HTTPMethod } from "@mycadet/shared/fetch";
import type { z } from "zod";

import type { MigrationAccess } from "../../daemon/daemon-readiness.js";
import type { RoutePolicy } from "../auth/route-policy.js";

export interface RouteQueryParam {
  name: string;
  type?: string;
  required?: boolean;
  description?: string;
  /** Full JSON Schema object — overrides `type` in generated OpenAPI spec. */
  schema?: Record<string, unknown>;
}

/**
 * Type constraint for a path parameter segment (`:paramName`).
 *
 * When a type is specified the router compiles a narrower regex for the
 * segment — e.g. `uuid` emits `[0-9a-fA-F]{8}-…` instead of the default
 * `[^/]+`. This eliminates ordering ambiguities between parameterized and
 * literal routes (a `/conversations/:id` with `type: "uuid"` will never
 * match `/conversations/search`).
 */
export interface RoutePathParam {
  name: string;
  /** Constrains the matched segment. Defaults to `"string"` (any non-slash chars). */
  type?: "string" | "uuid";
  description?: string;
}

/**
 * Content types a route can declare a request body for. `application/json`
 * is the implicit default when `requestBody` is a bare Zod schema, so it is
 * only spelled out here for the explicit `{ contentType, schema }` form.
 */
export type RouteRequestContentType =
  | "application/json"
  | "application/octet-stream"
  | "multipart/form-data";

/**
 * A route's request body. Either:
 * - a bare Zod schema, which is advertised as `application/json`, or
 * - an explicit `{ contentType, schema }` pair for non-JSON bodies (e.g. a
 *   raw `application/octet-stream` upload). `schema` may be a Zod schema or a
 *   plain JSON Schema fragment (e.g. `{ type: "string", format: "binary" }`).
 *
 * The OpenAPI generator turns this into the operation's `requestBody`, so the
 * generated client SDK describes a real body type instead of `never`. The HTTP
 * adapter parses the body off the request `Content-Type` header, so this field
 * is a codegen signal only and does not change runtime request handling.
 */
export type RouteRequestBody =
  | z.ZodType
  | {
      contentType: RouteRequestContentType;
      schema: z.ZodType | Record<string, unknown>;
    };

/**
 * Content types a route can declare a success response body for.
 * `application/json` is the implicit default when `responseBody` is a bare
 * Zod schema, so it is only spelled out here for the explicit
 * `{ contentType, schema }` form (e.g. a binary `application/octet-stream`
 * download or an `application/gzip` archive).
 */
export type RouteResponseContentType =
  | "application/json"
  | "application/octet-stream"
  | "application/gzip"
  | "application/pdf"
  | "application/zip"
  | "image/png";

/**
 * A route's success response body. Either:
 * - a bare Zod schema, which is advertised as `application/json`, or
 * - an explicit `{ contentType, schema }` pair for non-JSON responses (e.g. a
 *   binary download). `schema` may be a Zod schema or a plain JSON Schema
 *   fragment (e.g. `{ type: "string", format: "binary" }`, which is not
 *   expressible as a bare Zod type).
 *
 * The OpenAPI generator turns this into the operation's success response, so
 * the generated client SDK describes a real response type (e.g. `Blob`)
 * instead of `unknown`. Handlers serialize their own bytes via `RouteResponse`,
 * so this field is a codegen signal only and does not change runtime
 * response handling.
 */
export type RouteResponseBody =
  | z.ZodType
  | {
      contentType: RouteResponseContentType;
      schema: z.ZodType | Record<string, unknown>;
    };

/**
 * The HTTP router derives these headers from the verified `AuthContext` and
 * removes the actor ID when no actor is bound. The IPC adapter resolves the
 * first two and deletes the third (see {@link RouteHandlerArgs.headers}).
 *
 * A consumer that forwards `RouteHandlerArgs.headers` anywhere less trusted
 * (a user-authored `/x/*` handler) filters against this list, so adding a
 * fourth header does not widen that audience by default.
 */
export const IDENTITY_HEADERS = [
  "x-cadet-principal-type",
  "x-cadet-actor-principal-id",
  "x-cadet-subject",
] as const;

export interface RouteHandlerArgs {
  pathParams?: Record<string, string>;
  queryParams?: Record<string, string>;
  body?: Record<string, unknown>;
  rawBody?: Uint8Array;
  /**
   * The request URL exactly as received: percent-encoding intact in
   * `pathname`, repeated keys intact in `search`. Set by the HTTP router
   * alone (the IPC adapter drops any inbound value), so a handler that needs
   * wire-exact input treats `undefined` as "not served over HTTP".
   */
  rawUrl?: URL;
  /**
   * Caller identity ({@link IDENTITY_HEADERS}) alongside the transport's own
   * headers.
   *
   * The HTTP router derives all three from the verified `AuthContext`, so a
   * handler that elevates trust can gate on `x-cadet-principal-type` (e.g.
   * `"local"`) and on the `x-cadet-subject` a capability grant names.
   *
   * The IPC adapter (`injectLocalActorHeader`) has no verified context to
   * derive from: it resolves the principal type from the gateway-forwarded
   * header, else the gateway proxy marker, else `local`; fills the local
   * guardian's `x-cadet-actor-principal-id` when the caller sent none; and
   * drops `x-cadet-subject` outright, since nothing on that transport
   * verifies a subject. A subject therefore reaches a handler over HTTP only,
   * and a subject check fails closed over IPC.
   */
  headers?: Record<string, string>;
  /**
   * Abort signal tied to the client connection. Fired when the client
   * disconnects (e.g. SSE stream closed). The IPC adapter may pass
   * `undefined` when no abort semantic is available.
   */
  abortSignal?: AbortSignal;
}

/**
 * Subset of RouteHandlerArgs available to responseHeaders.
 * Excludes body/rawBody since header computation must be fast
 * and should not depend on the request payload.
 */
export type ResponseHeaderArgs = Pick<
  RouteHandlerArgs,
  "pathParams" | "queryParams" | "headers"
>;

/**
 * Wrapper for handlers that need to set per-response headers alongside
 * a non-JSON body (e.g. binary content with Content-Type, Content-Range).
 *
 * Unlike returning a raw `Response`, this is transport-agnostic — both
 * the HTTP and IPC adapters can interpret it.
 */
export class RouteResponse {
  constructor(
    public readonly body: BodyInit | null,
    public readonly headers: Record<string, string>,
    /**
     * Optional status override. When set, the HTTP router uses this
     * instead of the route-level `responseStatus`. This lets the handler
     * correct the status when the route-level callable can't fully
     * determine it (e.g. unparseable Range header → full file at 200,
     * not 206).
     */
    public readonly status?: number,
  ) {}
}

export interface BaseRouteDefinition {
  /** A leading slash reserves an exact root path. Other endpoints accept an optional /v1/ prefix. */
  endpoint: string;
  operationId: string;
  logging?: RouteLoggingConfig;
  /** Omit to require a ready database. Only repair routes may run on failure alone. */
  migrationAccess?: MigrationAccess;
}

export interface HttpRouteDefinition extends BaseRouteDefinition {
  method: HTTPMethod;
  policy: RoutePolicy | null;
  handler: (args: RouteHandlerArgs) => unknown | Promise<unknown>;
  summary?: string;
  description?: string;
  tags?: string[];
  pathParams?: RoutePathParam[];
  queryParams?: RouteQueryParam[];
  requestBody?: RouteRequestBody;
  rawRequestBody?: boolean;
  responseBody?: RouteResponseBody;
  responseStatus?: string | ((args: ResponseHeaderArgs) => string);
  requireGuardian?: boolean;
  isPublic?: boolean;
  responseHeaders?:
    | Record<string, string>
    | ((args: ResponseHeaderArgs) => Record<string, string>);
  additionalResponses?: Record<
    string,
    { description: string; schema?: z.ZodType }
  >;
}

export type RouteDefinition = HttpRouteDefinition;

export interface RouteLoggingConfig {
  disabled?: boolean;
  silenceSuccessAfter?: number;
}
