import { getLogger } from "../../util/logger.js";
import type { HttpMiddleware } from "./compose.js";

const requestLog = getLogger("http-request");

export const withRequestLogging: HttpMiddleware = (next) => {
  const loggedSuccesses = new Map<string, number>();

  return async (context) => {
    const { req, match } = context;
    if (match?.route.logging?.disabled) {
      return next(context);
    }
    const start = performance.now();
    const { method } = req;
    const path = new URL(req.url).pathname;

    let response: Response | undefined;
    try {
      response = await next(context);
    } catch (err) {
      const latencyMs = Math.round(performance.now() - start);
      requestLog.error(
        { method, path, latencyMs, err },
        `${method} ${path} -> error (${latencyMs}ms)`,
      );
      throw err;
    }

    const latencyMs = Math.round(performance.now() - start);
    const limit = match?.route.logging?.silenceSuccessAfter;
    if (
      match &&
      (!response || response.status < 400) &&
      limit !== undefined &&
      limit > 0
    ) {
      const { operationId } = match.route;
      const count = loggedSuccesses.get(operationId) ?? 0;
      if (count >= limit) {
        return response;
      }
      loggedSuccesses.set(operationId, count + 1);
    }

    if (!response) {
      requestLog.info(
        { method, path, latencyMs },
        `${method} ${path} -> ws-upgrade (${latencyMs}ms)`,
      );
      return response;
    }

    const { status } = response;
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    requestLog[level](
      {
        method,
        path,
        status,
        latencyMs,
        interfaceId: req.headers.get("x-cadet-interface-id") ?? "unknown",
        contentType: req.headers.get("content-type") ?? "unknown",
        userAgent: req.headers.get("user-agent") ?? "unknown",
      },
      `${method} ${path} -> ${status} (${latencyMs}ms)`,
    );
    return response;
  };
};
