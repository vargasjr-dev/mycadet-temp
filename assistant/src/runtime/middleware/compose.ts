import type { HttpContext } from "../http-types.js";

export type HttpHandler = (
  context: HttpContext,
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
