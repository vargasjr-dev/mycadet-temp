/**
 * The account-level OPERATOR route: the subscription state, waitlist
 * folded in — a waitlisted user reads `plan: null` with reason
 * `waitlisted`. Billing and cohort membership never live on the node,
 * so the row proxies verbatim to the cloud on the operator's own
 * credentials (the doctor's shape minus the assistant addressing). An
 * operator without a cloud token gets the 401 the dial turns into a
 * hidden profile section.
 */
import { loopbackSafeFetch } from "../loopback-fetch";
import { tokenAuthHeader } from "../cloud-auth";
import type { OperatorRequest } from "./routes";
import {
  UPSTREAM_TIMEOUT_MS,
  cloudOrigin,
  operatorError,
  readOperatorCloudToken,
} from "./cloud-proxy";

/**
 * Proxy the account dial to the cloud. The path is version-prefixed on
 * the cloud spelling (`/v1/account/...`) — the row's own pattern already
 * matched the caller's versioned or unversioned spelling.
 */
export async function runAccountSubscriptionRoute(
  _request: OperatorRequest,
): Promise<Response> {
  const token = readOperatorCloudToken();
  if (!token) {
    return operatorError(
      "Not logged in to Cadet Cloud, so the account reads are unavailable.",
      401,
    );
  }
  try {
    return await loopbackSafeFetch(`${cloudOrigin()}/v1/account/subscription`, {
      method: "GET",
      headers: tokenAuthHeader(token),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return operatorError("The cloud is unreachable.", 502);
  }
}
