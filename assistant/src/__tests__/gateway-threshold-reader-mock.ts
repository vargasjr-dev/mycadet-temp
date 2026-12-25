import { beforeEach } from "bun:test";

import { _clearGlobalCacheForTesting } from "../permissions/gateway-threshold-reader.js";
import { useGatewayRequests } from "./requests-mock.js";
export function useThresholdRequests() {
  const gateway = useGatewayRequests();
  beforeEach(() => {
    _clearGlobalCacheForTesting();
    gateway.on("get_conversation_threshold", () => null);
  });
  function setThreshold(value: string | undefined) {
    gateway.on("get_global_thresholds", () =>
      value
        ? { interactive: value, autonomous: value, headless: value }
        : undefined,
    );
  }
  return { gateway, setThreshold };
}
