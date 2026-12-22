import { afterEach, beforeEach } from "bun:test";

import {
  type GuardianDelivery,
  ResolveGuardianDeliveryRequestSchema,
} from "@mycadet/gateway-client";

import { invalidateGuardianDeliveryCache } from "../../contacts/guardian-delivery-reader.js";
import { useGatewayRequests } from "../requests-mock.js";

type Deliveries = GuardianDelivery[] | null;

/** Null models an unreachable gateway. An empty list is an authoritative response. */
export function useGuardianDeliveryRequests(
  read: () => Deliveries | Promise<Deliveries>,
) {
  const gateway = useGatewayRequests();
  beforeEach(() => {
    invalidateGuardianDeliveryCache();
    gateway.on("resolve_guardian_delivery", async ({ params }) => {
      const { channelTypes } =
        ResolveGuardianDeliveryRequestSchema.parse(params);
      const guardians = await read();
      if (guardians === null) {
        return undefined;
      }
      return {
        guardians: channelTypes?.length
          ? guardians.filter((g) => channelTypes.includes(g.channelType))
          : guardians,
      };
    });
  });
  afterEach(invalidateGuardianDeliveryCache);
}
