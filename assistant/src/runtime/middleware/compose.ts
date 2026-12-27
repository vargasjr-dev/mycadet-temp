import type { Server } from "bun";

import type { HttpMatch } from "../http-router.js";
import type { AllWebSocketData } from "../routes/websocket-routes.js";

export type HttpHandler = (
  match: HttpMatch,
  req: Request,
  url: URL,
  server?: Server<AllWebSocketData> | null,
) => Promise<Response | undefined>;

/** Wrap the next handler or return early. A successful Bun upgrade consumes
 * the request, so middleware must pass through an absent response. */
export type HttpMiddleware = (next: HttpHandler) => HttpHandler;

// Build once. Requests enter in declaration order and responses unwind in reverse.
export function composeMiddleware(
  middleware: readonly HttpMiddleware[],
  handler: HttpHandler,
): HttpHandler {
  return middleware.reduceRight((next, wrap) => wrap(next), handler);
}
