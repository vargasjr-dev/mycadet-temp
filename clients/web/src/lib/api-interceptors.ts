import { client as daemonClient } from "@/generated/daemon/client.gen";
import { client as gatewayClient } from "@/generated/gateway/client.gen";
import { ApiError, toApiError } from "@/utils/api-errors";
import { currentLocale } from "@/i18n";
import { getClientRegistrationHeaders } from "@/lib/client-identity";
import { getDeviceId } from "@/runtime/device-id";

/**
 * Builds a request interceptor for a HeyAPI client. Every remaining
 * generated client targets the self-hosted daemon (directly or through
 * the gateway ingress), so all assistant sub-resource paths ride the
 * same stamping.
 */
function createRequestInterceptor() {
  const route = async (request: Request): Promise<Request> => {
    const newRequest = new Request(request);

    for (const [name, value] of Object.entries(
      getClientRegistrationHeaders(),
    )) {
      newRequest.headers.set(name, value);
    }

    newRequest.headers.set("Accept-Language", currentLocale());

    const deviceId = getDeviceId();
    if (deviceId) {
      newRequest.headers.set("Cadet-Device-Id", deviceId);
    }

    return newRequest;
  };

  return async (request: Request): Promise<Request> => {
    return route(request);
  };
}

/** Shared by the daemon and gateway clients. */
export const daemonRequestInterceptor = createRequestInterceptor();

const gatewayRequestInterceptor = createRequestInterceptor();

export function daemonErrorInterceptor(
  error: unknown,
  response: Response | undefined,
  _request: Request | undefined,
  options: { throwOnError?: boolean },
): unknown {
  if (!options.throwOnError) {
    return error;
  }
  if (error instanceof ApiError) {
    return error;
  }
  if (!response || response.ok) {
    return error;
  }
  return toApiError(error, response);
}

// Register the post-resume counting window here, alongside the interceptors
// that feed it. `main.tsx` imports this module for its side effects before
// React renders, so the counter's `app.resume` handler lands ahead of every
// subscriber the React tree adds and the requests they fire synchronously on
// resume are counted. See the function's docstring for why a React effect
// cannot give that guarantee.

daemonClient.interceptors.request.use(daemonRequestInterceptor);
daemonClient.interceptors.error.use(daemonErrorInterceptor);

// Gateway client uses the same routing as daemon: all gateway endpoints
// are proxied through the same self-hosted ingress / platform gateway path.
// Gateway-only responses do not prove daemon readiness.
gatewayClient.interceptors.request.use(gatewayRequestInterceptor);
gatewayClient.interceptors.error.use(daemonErrorInterceptor);

for (const apiClient of [daemonClient, gatewayClient]) {
  apiClient.setConfig({ parseAs: "json" });
}
