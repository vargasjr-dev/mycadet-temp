/**
 * The gateway verifies credentials and replaces caller-supplied identity headers.
 * The host-only runtime uses that identity for authorization.
 */

import { getLogger } from "../../util/logger.js";
import { buildAuthContext } from "./context.js";
import { CURRENT_POLICY_EPOCH } from "./policy.js";
import { parseSub } from "./subject.js";
import type { AuthContext, TokenClaims } from "./types.js";

const log = getLogger("auth-middleware");

const SUBJECT_HEADER = "x-cadet-subject";
const PRINCIPAL_TYPE_HEADER = "x-cadet-principal-type";
const SCOPE_PROFILE_HEADER = "x-cadet-scope-profile";

export type AuthenticateResult =
  | { ok: true; context: AuthContext }
  | { ok: false; response: Response };

/**
 * Build an AuthContext from the gateway-forwarded identity headers.
 *
 * The subject header is the source of truth: it is run through the same
 * subject grammar the verified claims were minted against, so principal
 * type, actor principal id, and conversation id all derive from one
 * value. The principal-type header must agree — the gateway sets both
 * from the same verified claims, and a disagreement means a mangled hop.
 */
export function buildAuthContextFromForwardedIdentity(
  headers: Headers,
): { ok: true; context: AuthContext } | { ok: false; reason: string } {
  const subject = headers.get(SUBJECT_HEADER)?.trim();
  const principalTypeHeader = headers.get(PRINCIPAL_TYPE_HEADER)?.trim();

  if (!subject) {
    return { ok: false, reason: "no_forwarded_identity" };
  }

  const subResult = parseSub(subject);
  if (!subResult.ok) {
    return { ok: false, reason: subResult.reason };
  }
  if (principalTypeHeader && principalTypeHeader !== subResult.principalType) {
    return {
      ok: false,
      reason: `forwarded_identity_mismatch: subject says ${subResult.principalType}, header says ${principalTypeHeader}`,
    };
  }

  // Unknown profiles grant no scopes.
  const scopeProfileHeader = headers.get(SCOPE_PROFILE_HEADER)?.trim() ?? "";
  const claims: TokenClaims = {
    iss: "cadet-auth",
    aud: "cadet-daemon",
    sub: subject,
    scope_profile: scopeProfileHeader,
    exp: 0,
    policy_epoch: CURRENT_POLICY_EPOCH,
    iat: 0,
    jti: "",
  };

  return buildAuthContext(claims);
}

/**
 * Resolve the caller identity of an incoming HTTP request.
 *
 * Returns an AuthContext on success, or an error Response on failure.
 * The caller should return the error Response directly to the client.
 */
export function authenticateRequest(req: Request): AuthenticateResult {
  const path = new URL(req.url).pathname;
  const forwarded = buildAuthContextFromForwardedIdentity(req.headers);
  if (forwarded.ok) {
    return forwarded;
  }

  if (forwarded.reason !== "no_forwarded_identity") {
    log.warn(
      { reason: forwarded.reason, path },
      "Auth denied: forwarded identity rejected",
    );
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: `Invalid identity: ${forwarded.reason}`,
          },
        },
        { status: 401 },
      ),
    };
  }

  log.warn(
    { reason: "missing_identity", path },
    "Auth denied: no forwarded identity headers",
  );
  return {
    ok: false,
    response: Response.json(
      {
        error: {
          code: "UNAUTHORIZED",
          message: "Missing identity headers",
        },
      },
      { status: 401 },
    ),
  };
}
