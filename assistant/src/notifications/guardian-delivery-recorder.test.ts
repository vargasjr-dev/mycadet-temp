import { describe, expect, test } from "bun:test";

import { useGuardianRequests } from "../__tests__/guardian-gateway-sim.js";
import { recordGuardianRequestDeliveries } from "./guardian-delivery-recorder.js";
import type { NotificationDeliveryResult } from "./types.js";

const sim = useGuardianRequests();
describe("recordGuardianRequestDeliveries", () => {
  test("records rows only for addressable channels, skipping platform", async () => {
    const deliveryResults: NotificationDeliveryResult[] = [
      {
        channel: "cadet",
        destination: "cadet",
        status: "sent",
        conversationId: "conv-1",
      },
      {
        // A forced platform push has no endpoint, so the broadcaster falls
        // back to the channel name as the destination -- it must never be
        // persisted as a destinationChatId.
        channel: "platform",
        destination: "platform",
        status: "pending",
      },
      {
        channel: "telegram",
        destination: "12345",
        status: "sent",
        conversationId: "conv-1",
        messageId: "tg-77",
      },
    ];

    await recordGuardianRequestDeliveries({
      requestId: "req-1",
      deliveryResults,
    });

    expect(sim.deliveries).toMatchObject([
      { requestId: "req-1", destinationChannel: "cadet", status: "sent" },
      {
        requestId: "req-1",
        destinationChannel: "telegram",
        destinationChatId: "12345",
        destinationMessageId: "tg-77",
        status: "sent",
      },
    ]);
  });
});
