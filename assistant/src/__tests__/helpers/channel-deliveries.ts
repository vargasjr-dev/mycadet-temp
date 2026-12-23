import { afterEach, beforeEach, spyOn } from "bun:test";

import type {
  ChannelDeliveryResult,
  ChannelReplyPayload,
} from "@mycadet/gateway-client";

import { DIRECT_DELIVERY_CHANNELS } from "../../messaging/providers/callback-routing.js";
import type { EditTarget } from "../../messaging/providers/channel-transport.js";
import { getTransportForChannel } from "../../messaging/providers/index.js";

/** Capture direct provider calls after the real gateway client has routed the callback. */
export function useChannelDeliveries(
  deliver: (
    url: string,
    payload: ChannelReplyPayload,
  ) => Promise<ChannelDeliveryResult | void>,
  edit?: (url: string, target: EditTarget) => void,
) {
  const restore: Array<() => void> = [];
  beforeEach(() => {
    for (const channel of DIRECT_DELIVERY_CHANNELS) {
      const transport = getTransportForChannel(channel);
      if (!transport) {
        throw new Error("Missing transport for " + channel);
      }
      const delivery = spyOn(transport, "deliver").mockImplementation(
        async (ctx, payload) =>
          (await deliver(ctx.callbackUrl, payload)) ?? { ok: true },
      );
      restore.push(() => delivery.mockRestore());
      if (edit && transport.edit) {
        const editing = spyOn(transport, "edit").mockImplementation(
          async (ctx, target) => {
            edit(ctx.callbackUrl, target);
            return { ok: true };
          },
        );
        restore.push(() => editing.mockRestore());
      }
    }
  });
  afterEach(() => {
    for (const reset of restore.splice(0)) {
      reset();
    }
  });
}
