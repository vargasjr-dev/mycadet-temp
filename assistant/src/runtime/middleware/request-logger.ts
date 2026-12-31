import { getLogger } from "../../util/logger.js";
import type { HttpMiddleware } from "./compose.js";

const requestLog = getLogger("http-request");

export const withRequestLogging: HttpMiddleware = (next) => {
  const loggedSuccesses = new Map<string, number>();

  return async (context) => {
    const { req, url, match } = context;
    if (match && "route" in match && match.route.logging?.disabled) {
      return next(context);
    }
    const start = performance.now();
    const { method } = req;
    const path = url.pathname;
    const versioned = path.startsWith("/v1/");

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
    if (!response) {
      requestLog.info(
        { method, path, latencyMs },
        `${method} ${path} -> ws-upgrade (${latencyMs}ms)`,
      );
      return response;
    }

    const { status } = response;
    if (status < 400 && versioned && match && "route" in match) {
      const { logging, operationId } = match.route;
      const limit = logging?.silenceSuccessAfter;
      if (limit !== undefined && limit > 0) {
        const count = loggedSuccesses.get(operationId) ?? 0;
        if (count >= limit) {
          return response;
        }
        loggedSuccesses.set(operationId, count + 1);
      }
    }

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
