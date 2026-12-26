import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { installFastTimers } from "../../__tests__/fast-timers.js";
import { useCloudIdentity } from "../../__tests__/helpers/cloud.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { saveRawConfig } from "../../config/loader.js";
import type { ChannelDeliveryPayload, ChannelDestination } from "../types.js";
import { CloudPushAdapter } from "./cloud.js";

let restoreTimers: (() => void) | undefined;
afterEach(() => {
  restoreTimers?.();
  restoreTimers = undefined;
});
let onRetrySleep: () => void = () => {};

const cloud = useCloudIdentity();
function dispatchCalls() {
  return mockHttp()
    .calls()
    .map((call) => ({ ...call, body: jsonObjectSchema.parse(call.body) }));
}
const fetchResponses: Array<{ status: number; body?: string }> = [];

// ── Helpers ──────────────────────────────────────────────────────────────────

function makePayload(
  overrides?: Partial<ChannelDeliveryPayload>,
): ChannelDeliveryPayload {
  return {
    deliveryId: "delivery-uuid-1",
    correlationId: "signal-1",
    sourceEventName: "schedule.notify",
    copy: { title: "Reminder", body: "Check the oven!" },
    deepLinkTarget: { type: "conversation", id: "conv-1" },
    contextPayload: { jobId: "job-1" },
    urgency: "medium",
    ...overrides,
  };
}

function makeDestination(
  overrides?: Partial<ChannelDestination>,
): ChannelDestination {
  return {
    channel: "platform",
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("CloudPushAdapter", () => {
  beforeEach(() => {
    saveRawConfig({});
    cloud("test-assistant-id");
    fetchResponses.length = 0;
    onRetrySleep = () => {};
    mockHttp().on("platform.a", () => {
      // Accelerate retries only after credential lookup has settled.
      restoreTimers ??= installFastTimers(() => onRetrySleep());
      const { status, body } = fetchResponses.shift() ?? {
        status: 200,
        body: "{}",
      };
      return new Response(body, { status });
    });
  });

  test("skips a disabled chat reply without sending a native push", async () => {
    setConfig("notifications", { newMessageEnabled: false });
    const result = await new CloudPushAdapter().send(
      makePayload({ sourceEventName: "chat.assistant_reply" }),
      makeDestination(),
    );
    expect(result).toMatchObject({
      success: false,
      skipped: true,
      remotePushAccepted: false,
    });
    expect(dispatchCalls()).toHaveLength(0);
  });

  test("rechecks the setting after platform client creation", async () => {
    const pending = new CloudPushAdapter().send(
      makePayload({ sourceEventName: "chat.assistant_reply" }),
      makeDestination(),
    );
    setConfig("notifications", { newMessageEnabled: false });
    const result = await pending;
    expect(result).toMatchObject({
      success: false,
      skipped: true,
      remotePushAccepted: false,
    });
    expect(dispatchCalls()).toHaveLength(0);
  });

  test.each([false, true])(
    "stops retries after disabling replies (accepted push: %s)",
    async (accepted) => {
      fetchResponses.push({
        status: 503,
        body: accepted ? '{"accepted_platforms":["ios"]}' : "{}",
      });
      onRetrySleep = () => {
        setConfig("notifications", { newMessageEnabled: false });
      };
      const result = await new CloudPushAdapter().send(
        makePayload({ sourceEventName: "chat.assistant_reply" }),
        makeDestination(),
      );
      expect(dispatchCalls()).toHaveLength(1);
      expect(result).toMatchObject({
        success: accepted,
        skipped: !accepted,
        remotePushAccepted: accepted,
        remotePushPlatforms: accepted ? ["ios"] : undefined,
      });
    },
  );

  test.each([
    "schedule.result",
    "schedule.notify",
    "guardian.question",
    "activity.failed",
    "chat.assistant_reply.extra",
  ])(
    "keeps %s native push enabled when ordinary reply alerts are off",
    async (sourceEventName) => {
      setConfig("notifications", { newMessageEnabled: false });
      const result = await new CloudPushAdapter().send(
        makePayload({ sourceEventName }),
        makeDestination(),
      );
      expect(result.success).toBe(true);
      expect(dispatchCalls()).toHaveLength(1);
    },
  );

  test("channel is 'platform'", () => {
    expect(new CloudPushAdapter().channel).toBe("platform");
  });

  test("POSTs to the correct dispatch endpoint with snake_case body", async () => {
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(dispatchCalls()).toHaveLength(1);

    const call = dispatchCalls()[0]!;
    expect(call.url).toBe(
      "https://platform.a/v1/assistants/test-assistant-id/push/dispatch/",
    );
    expect(call.method).toBe("POST");
    expect(call.body.delivery_id).toBe("signal-1");
    expect(call.body.source_event_name).toBe("schedule.notify");
    expect(call.body.title).toBe("Reminder");
    expect(call.body.body).toBe("Check the oven!");
    expect(call.body.deep_link_metadata).toEqual({
      type: "conversation",
      id: "conv-1",
    });
    expect(call.body.context_payload).toEqual({ jobId: "job-1" });
    expect(call.body.target_guardian_principal_id).toBeUndefined();
  });

  test("sets target_guardian_principal_id for guardian-sensitive events", async () => {
    const adapter = new CloudPushAdapter();
    const payload = makePayload({ sourceEventName: "guardian.question" });
    const destination = makeDestination({
      metadata: { guardianPrincipalId: "principal-xyz" },
    });

    const result = await adapter.send(payload, destination);

    expect(result.success).toBe(true);
    expect(dispatchCalls()[0]?.body.target_guardian_principal_id).toBe(
      "principal-xyz",
    );
  });

  test.each(["chat.assistant_reply", "schedule.result", "activity.complete"])(
    "%s targets the resolved completion recipient",
    async (sourceEventName) => {
      const adapter = new CloudPushAdapter();
      const result = await adapter.send(
        makePayload({
          sourceEventName,
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-1",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
          },
        }),
        makeDestination({ metadata: { guardianPrincipalId: "principal-1" } }),
      );

      expect(result.success).toBe(true);
      expect(dispatchCalls()[0]?.body.target_guardian_principal_id).toBe(
        "principal-1",
      );
    },
  );

  test.each([undefined, "  ", "other-principal"])(
    "does not send typed completion preview with unavailable recipient %s",
    async (guardianPrincipalId) => {
      const adapter = new CloudPushAdapter();
      const result = await adapter.send(
        makePayload({
          sourceEventName: "activity.complete",
          contextPayload: {
            completion: {
              workId: "task-1",
              conversationId: "conv-1",
              recipientPrincipalId: "principal-1",
              owner: "parent_continuation",
            },
          },
        }),
        makeDestination({ metadata: { guardianPrincipalId } }),
      );

      expect(result).toEqual({
        success: false,
        error: "completion recipient unavailable",
      });
      expect(dispatchCalls()).toEqual([]);
    },
  );

  test.each(["chat.assistant_reply", "schedule.result"])(
    "%s preserves owner-scoped push when recipient lookup is unavailable",
    async (sourceEventName) => {
      const result = await new CloudPushAdapter().send(
        makePayload({ sourceEventName }),
        makeDestination(),
      );

      expect(result.success).toBe(true);
      expect(dispatchCalls()).toHaveLength(1);
      expect(
        dispatchCalls()[0]?.body.target_guardian_principal_id,
      ).toBeUndefined();
    },
  );

  test.each([
    null,
    {},
    {
      workId: "task-1",
      conversationId: "conv-private",
      recipientPrincipalId: "principal-1",
      owner: "unknown",
    },
  ])(
    "malformed ownership %j never dispatches a mobile preview",
    async (completion) => {
      const result = await new CloudPushAdapter().send(
        makePayload({
          sourceEventName: "activity.complete",
          urgency: "high",
          copy: { title: "Private result", body: "Sensitive result preview." },
          contextPayload: { completion },
        }),
        makeDestination({ metadata: { guardianPrincipalId: "principal-1" } }),
      );

      expect(result).toEqual({
        success: false,
        error: "completion recipient unavailable",
      });
      expect(dispatchCalls()).toEqual([]);
    },
  );

  test("omits target_guardian_principal_id for non-guardian events even with principalId in metadata", async () => {
    const adapter = new CloudPushAdapter();
    const payload = makePayload({ sourceEventName: "schedule.notify" });
    const destination = makeDestination({
      metadata: { guardianPrincipalId: "principal-xyz" },
    });

    const result = await adapter.send(payload, destination);

    expect(result.success).toBe(true);
    expect(
      dispatchCalls()[0]?.body.target_guardian_principal_id,
    ).toBeUndefined();
  });

  test("returns failure when platform client is unavailable", async () => {
    cloud(null);
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(false);
    expect(result.error).toContain("platform client unavailable");
    expect(dispatchCalls()).toHaveLength(0);
  });

  test("retries on 5xx responses and succeeds on eventual 200", async () => {
    fetchResponses.push(
      { status: 503, body: "service unavailable" },
      { status: 500, body: "internal error" },
      { status: 200, body: "{}" },
    );
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(dispatchCalls()).toHaveLength(3);
  });

  test("returns failure after exhausting all retries on persistent 5xx", async () => {
    fetchResponses.push(
      { status: 500, body: "error" },
      { status: 502, body: "bad gateway" },
      { status: 503, body: "unavailable" },
      { status: 500, body: "still failing" },
    );
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(false);
    expect(result.error).toContain("500");
    // 1 initial + 3 retries = 4 attempts
    expect(dispatchCalls()).toHaveLength(4);
  });

  test("bounds every attempt with an abort signal", async () => {
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(dispatchCalls()[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("retries attempts that abort on the per-attempt timeout", async () => {
    let attempt = 0;
    mockHttp().on("platform.a", () => {
      restoreTimers ??= installFastTimers(() => onRetrySleep());
      if (++attempt === 1) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return Response.json({ tokens_sent: 1 });
    });

    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.remotePushAccepted).toBe(true);
    expect(dispatchCalls()).toHaveLength(2);
  });

  test("does not retry on 4xx responses", async () => {
    fetchResponses.push({ status: 400, body: "bad request" });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(false);
    expect(result.error).toContain("400");
    expect(dispatchCalls()).toHaveLength(1);
  });

  test("preserves an explicit empty platform list with legacy acceptance", async () => {
    fetchResponses.push({
      status: 200,
      body: '{"tokens_sent":2,"accepted_platforms":[]}',
    });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.remotePushAccepted).toBe(true);
    expect(result.remotePushPlatforms).toEqual([]);
  });

  test("preserves a successful provider from the final partial 503", async () => {
    fetchResponses.push(
      {
        status: 503,
        body: '{"accepted_platforms":["ios"]}',
      },
      { status: 503, body: "{}" },
      { status: 503, body: "{}" },
      {
        status: 503,
        body: '{"accepted_platforms":["android"]}',
      },
    );

    const result = await new CloudPushAdapter().send(
      makePayload(),
      makeDestination(),
    );

    expect(result.success).toBe(false);
    expect(result.remotePushPlatforms).toEqual(["ios", "android"]);
  });

  test("reports remotePushAccepted: false on 202 skipped (flag off)", async () => {
    fetchResponses.push({
      status: 202,
      body: '{"skipped": "flag_off"}',
    });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.remotePushAccepted).toBe(false);
  });

  test("reports remotePushAccepted: false on 200 with tokens_sent 0", async () => {
    fetchResponses.push({
      status: 200,
      body: '{"idempotent": true, "tokens_sent": 0}',
    });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.remotePushAccepted).toBe(false);
  });

  test("reports remotePushAccepted: false when the success body is unparseable", async () => {
    fetchResponses.push({ status: 200, body: "not json" });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(true);
    expect(result.remotePushAccepted).toBe(false);
  });

  test("leaves remotePushAccepted unset on non-2xx failure", async () => {
    fetchResponses.push({ status: 400, body: "bad request" });
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(false);
    expect(result.remotePushAccepted).toBeUndefined();
  });

  test("leaves remotePushAccepted unset when the cloud client is unavailable", async () => {
    cloud(null);
    const adapter = new CloudPushAdapter();
    const result = await adapter.send(makePayload(), makeDestination());

    expect(result.success).toBe(false);
    expect(result.remotePushAccepted).toBeUndefined();
  });

  // A lock screen renders no markdown, so any marker that survives to the
  // dispatch body reads as literal punctuation. See `stripMarkdownForPreview`.
  describe("markdown flattening", () => {
    test("flattens markdown out of the dispatched title and body", async () => {
      const adapter = new CloudPushAdapter();
      const payload = makePayload({
        copy: {
          title: "**Build** finished",
          body: [
            "Here is the clip: ![cadet scene](cadet://workspace/a.mp4)",
            "```ts",
            "const a = 1;",
            "```",
            "| name | value |",
            "| --- | --- |",
            "| a | 1 |",
          ].join("\n"),
        },
      });

      const result = await adapter.send(payload, makeDestination());

      expect(result.success).toBe(true);
      const dispatched = dispatchCalls()[0]!.body;
      expect(dispatched.title).toBe("Build finished");
      const dispatchedBody = dispatched.body;
      if (typeof dispatchedBody !== "string") {
        throw new Error("Expected a notification body");
      }
      expect(dispatchedBody).not.toContain("![");
      expect(dispatchedBody).not.toContain("```");
      expect(dispatchedBody).not.toContain("|");
      expect(dispatchedBody).toContain("Here is the clip:");
      expect(dispatchedBody).toContain("const a = 1;");
      expect(dispatchedBody).toContain("name value");
    });

    // Guardian question copy joins its question and instruction with a blank
    // line, and iOS renders the break, so flattening must not collapse it.
    test("preserves newlines in the dispatched body", async () => {
      const adapter = new CloudPushAdapter();
      const payload = makePayload({
        copy: {
          title: "Question",
          body: "Should I book the flight?\n\nReply here to answer.",
        },
      });

      const result = await adapter.send(payload, makeDestination());

      expect(result.success).toBe(true);
      expect(dispatchCalls()[0]!.body.body).toBe(
        "Should I book the flight?\n\nReply here to answer.",
      );
    });

    test("leaves plain prose untouched", async () => {
      const adapter = new CloudPushAdapter();
      const result = await adapter.send(makePayload(), makeDestination());

      expect(result.success).toBe(true);
      expect(dispatchCalls()[0]!.body.title).toBe("Reminder");
      expect(dispatchCalls()[0]!.body.body).toBe("Check the oven!");
    });

    // The pass-through path copies a verbatim `requestedMessage` into both the
    // title and the body, so media-only copy flattens both to nothing. Every
    // empty-copy guard in the pipeline runs upstream of this adapter, and the
    // platform's serializer rejects a blank title, so an unrecovered field
    // costs the whole notification.
    describe("copy that flattens to nothing", () => {
      test("names the media instead of dispatching blank fields", async () => {
        const adapter = new CloudPushAdapter();
        const embed = "![clip](cadet://workspace/a.mp4)";
        const payload = makePayload({ copy: { title: embed, body: embed } });

        const result = await adapter.send(payload, makeDestination());

        expect(result.success).toBe(true);
        expect(dispatchCalls()[0]!.body.title).toBe("Sent clip");
        expect(dispatchCalls()[0]!.body.body).toBe("Sent clip");
      });

      test("counts several embeds", async () => {
        const adapter = new CloudPushAdapter();
        const embeds =
          "![one](cadet://workspace/1.mp4) ![two](https://e.com/2.png)";
        const payload = makePayload({ copy: { title: embeds, body: embeds } });

        await adapter.send(payload, makeDestination());

        expect(dispatchCalls()[0]!.body.title).toBe("Sent 2 attachments");
      });

      // Nothing nameable is left, so the original beats a blank field: ugly
      // copy still delivers, an empty title is a 400.
      test("keeps the original when there is no media to name", async () => {
        const adapter = new CloudPushAdapter();
        const payload = makePayload({ copy: { title: "###", body: "###" } });

        await adapter.send(payload, makeDestination());

        expect(dispatchCalls()[0]!.body.title).toBe("###");
      });
    });
  });

  test("omits optional fields when absent from payload", async () => {
    const adapter = new CloudPushAdapter();
    const payload: ChannelDeliveryPayload = {
      sourceEventName: "schedule.notify",
      copy: { title: "Hi", body: "Hello" },
      urgency: "medium",
    };

    const result = await adapter.send(payload, makeDestination());

    expect(result.success).toBe(true);
    const body = dispatchCalls()[0]?.body ?? {};
    expect(body.delivery_id).toBeUndefined();
    expect(body.deep_link_metadata).toBeUndefined();
    expect(body.context_payload).toBeUndefined();
  });
});
