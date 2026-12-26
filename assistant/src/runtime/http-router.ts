import { tokenMayReachRoute } from "@mycadet/gateway-client";

import { getLogger } from "../util/logger.js";
import { enforcePolicy, type RoutePolicy } from "./auth/route-policy.js";
import type { AuthContext } from "./auth/types.js";
import { httpError } from "./http-errors.js";
import { withErrorHandling } from "./middleware/error-handler.js";
import { handleHttpRoute } from "./routes/http-adapter.js";
import { ROUTES } from "./routes/index.js";
import type { RouteDefinition } from "./routes/types.js";
import { resolveSharedPrincipalFresh } from "./shared-principal-lookup.js";

const log = getLogger("http-router");

const UUID_PATTERN =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

// Only parameterized paths need a regex. Keep matching in declaration order
// so a literal path and a wildcard retain their existing precedence.
const patterns = new WeakMap<RouteDefinition, RegExp>();

function pathPattern(route: RouteDefinition): RegExp {
  const cached = patterns.get(route);
  if (cached) {
    return cached;
  }

  const source = route.endpoint
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) {
        return RegExp.escape(segment);
      }
      const wildcard = segment.endsWith("*");
      const name = wildcard ? segment.slice(1, -1) : segment.slice(1);
      const param = route.pathParams?.find((item) => item.name === name);
      const pattern = wildcard
        ? ".+"
        : param?.type === "uuid"
          ? UUID_PATTERN
          : "[^/]+";
      return `(?<${name}>${pattern})`;
    })
    .join("/");
  const pattern = new RegExp(`^${source}$`);
  patterns.set(route, pattern);
  return pattern;
}

export function matchRoute(
  method: string,
  endpoint: string,
) {
  const path = endpoint.replace(/\/$/, "");
  for (const route of ROUTES) {
    if (route.method !== method) {
      continue;
    }
    if (!route.endpoint.includes(":")) {
      if (route.endpoint === path) {
        return { route, captures: {}, endpoint };
      }
      continue;
    }
    const match = pathPattern(route).exec(path);
    if (match) {
      return { route, captures: match.groups ?? {}, endpoint };
    }
  }
  return null;
}

export async function dispatchRoute(
  match: ReturnType<typeof matchRoute>,
  req: Request,
  url: URL,
  authContext: AuthContext,
): Promise<Response | null> {
  if (!match) {
    return null;
  }
  const { route, captures, endpoint } = match;
  const trustDenied = await enforceTrustClass(
    route.endpoint,
    route.policy,
    authContext,
  );
  if (trustDenied) {
    return trustDenied;
  }

  const params: Record<string, string> = {};
  try {
    for (const [key, value] of Object.entries(captures)) {
      params[key] = decodeURIComponent(value);
    }
  } catch {
    return httpError(
      "BAD_REQUEST",
      "Malformed percent-encoding in URL path parameter",
      400,
    );
  }

  const policyDenied = enforcePolicy(route.endpoint, route.policy, authContext);
  if (policyDenied) {
    return policyDenied;
  }

  // TODO: Let's delete `withErrorHandling` outright. `handleHttpRoute` already does 
  //       try/catch logic, so we can just move withErrorHandling's error logic there
  return withErrorHandling(endpoint, () =>
    handleHttpRoute(route, { req, url, authContext, params }),
  );
}

async function enforceTrustClass(
  endpoint: string,
  policy: RoutePolicy | null,
  authContext: AuthContext,
): Promise<Response | null> {
  const principalId = authContext.actorPrincipalId;
  const admitted = await tokenMayReachRoute(
    authContext.scopeProfile,
    policy?.allowedTrustClasses,
    async () =>
      principalId
        ? (await resolveSharedPrincipalFresh(principalId)).trustClass
        : undefined,
  );
  if (admitted) {
    return null;
  }
  log.warn(
    {
      endpoint,
      scopeProfile: authContext.scopeProfile,
      actorPrincipalId: principalId,
    },
    "Route policy denied: trust class not admitted",
  );
  return httpError("NOT_FOUND", "Not found", 404);
}
