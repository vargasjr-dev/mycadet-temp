import { describe, expect, test } from "bun:test";

import { buildAssistantEvent } from "../assistant-event.js";
import { setHubPublishOverrideForTesting } from "../assistant-event-hub.js";

const { buildDeprecatedRouteContext } =
  await import("./deprecated-route-context.js");

describe("deprecated route context shim", () => {
  test("assistantEventHub.publish forwards to publishEvent", async () => {
    const ctx = buildDeprecatedRouteContext();
    const event = buildAssistantEvent({
      type: "sync_changed",
      tags: ["test:items"],
    });
    const options = { excludeClientId: "tab-1" };

    const published: unknown[] = [];
    setHubPublishOverrideForTesting((event, options) => {
      published.push({ event, options });
    });
    try {
      await ctx.assistantEventHub.publish(event, options);
    } finally {
      setHubPublishOverrideForTesting();
    }
    expect(published).toEqual([
      {
        event: {
          id: event.id,
          emittedAt: event.emittedAt,
          message: event.message,
        },
        options,
      },
    ]);
  });
  test("the context and its members are frozen", () => {
    const ctx = buildDeprecatedRouteContext();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.assistantEventHub)).toBe(true);
    expect(Object.isFrozen(ctx.conversations)).toBe(true);
  });
});
