/**
 * The account-level OPERATOR routes: the subscription state and the
 * waitlist flag. Both are cloud-owned — billing and cohort membership
 * never live on the node — so each row proxies verbatim to the cloud on
 * the operator's own credentials, the doctor's shape minus the assistant
 * addressing. An operator without a cloud token gets the 401 the dial
 * turns into a hidden profile section.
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
 * Proxy one account dial to the cloud. The paths are version-prefixed on
 * the cloud spelling (`/v1/account/...`) — the row's own pattern already
 * matched the caller's versioned or unversioned spelling.
 */
async function proxyAccountDial(tailPath: string): Promise<Response | null> {
  const token = readOperatorCloudToken();
  if (!token) {
    return operatorError(
      "Not logged in to Cadet Cloud, so the account reads are unavailable.",
      401,
    );
  }
  try {
    return await loopbackSafeFetch(`${cloudOrigin()}${tailPath}`, {
      method: "GET",
      headers: tokenAuthHeader(token),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return operatorError("The cloud is unreachable.", 502);
  }
}

export async function runAccountSubscriptionRoute(
  _request: OperatorRequest,
): Promise<Response> {
  return (
    (await proxyAccountDial("/v1/account/subscription")) ??
    operatorError("The account reads are unavailable.", 503)
  );
}

export async function runAccountWaitlistRoute(
  _request: OperatorRequest,
): Promise<Response> {
  return (
    (await proxyAccountDial("/v1/account/waitlist")) ??
    operatorError("The account reads are unavailable.", 503)
  );
}
