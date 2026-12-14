import { describe, expect, test } from "bun:test";

import type { AssistantEvent } from "../api/index.js";
import {
  type AssistantEventEnvelope,
  AssistantEventEnvelopeSchema,
} from "../api/index.js";
import {
  buildAssistantEvent,
  formatSseFrame,
  formatSseHeartbeat,
} from "./assistant-event.js";
import { AssistantEventHub } from "./assistant-event-hub.js";

// ── Type / shape tests ────────────────────────────────────────────────────────

describe("AssistantEventEnvelope shape", () => {
  test("accepts a minimal valid event", () => {
    const event: AssistantEventEnvelope = {
      id: "evt_001",
      emittedAt: "2026-02-18T21:20:00.000Z",
      message: {
        type: "assistant_text_delta",
        conversationId: "conv_456",
        text: "Working on it...",
      },
    };

    expect(event.id).toBe("evt_001");
    expect(event.conversationId).toBeUndefined();
    expect(event.emittedAt).toBe("2026-02-18T21:20:00.000Z");
    expect(event.message.type).toBe("assistant_text_delta");
  });

  test("accepts a full event with conversationId", () => {
    const event: AssistantEventEnvelope = {
      id: "evt_002",
      conversationId: "conv_456",
      emittedAt: "2026-02-18T21:20:00.000Z",
      message: {
        type: "message_complete",
        conversationId: "conv_456",
      },
    };

    expect(event.conversationId).toBe("conv_456");
    expect(event.message.type).toBe("message_complete");
  });
});

// ── SSE framing tests ─────────────────────────────────────────────────────────

describe("formatSseFrame", () => {
  const baseEvent: AssistantEventEnvelope = {
    id: "evt_003",
    conversationId: "sess_xyz",
    emittedAt: "2026-02-18T00:00:00.000Z",
    message: {
      type: "assistant_text_delta",
      conversationId: "sess_xyz",
      text: "hello",
    },
  };

  test("produces event, id, and data lines followed by blank line", () => {
    const frame = formatSseFrame(baseEvent);
    const lines = frame.split("\n");

    expect(lines[0]).toBe("event: assistant_event");
    expect(lines[1]).toBe(`id: ${baseEvent.id}`);
    expect(lines[2]).toStartWith("data: ");
    // Trailing blank line: frame ends with \n\n, so last two entries are '' ''
    expect(lines[lines.length - 1]).toBe("");
    expect(lines[lines.length - 2]).toBe("");
  });

  test("data line contains valid JSON matching the event", () => {
    const frame = formatSseFrame(baseEvent);
    const dataLine = frame.split("\n").find((l) => l.startsWith("data: "))!;
    const parsed = AssistantEventEnvelopeSchema.parse(
      JSON.parse(dataLine.slice("data: ".length)),
    );

    expect(parsed.id).toBe(baseEvent.id);
    expect(parsed.conversationId).toBe(baseEvent.conversationId);
    expect(parsed.emittedAt).toBe(baseEvent.emittedAt);
    expect(parsed.message.type).toBe("assistant_text_delta");
  });

  test("id line uses the event id verbatim", () => {
    const event: AssistantEventEnvelope = {
      ...baseEvent,
      id: "unique-evt-id-xyz",
    };
    const frame = formatSseFrame(event);
    expect(frame).toContain("id: unique-evt-id-xyz\n");
  });

  test("strips newline characters from event.id to prevent SSE frame injection", () => {
    const event: AssistantEventEnvelope = {
      ...baseEvent,
      id: 'foo\ndata: {"injected":true}',
    };
    const frame = formatSseFrame(event);
    const lines = frame.split("\n");
    // id line must not contain the injected payload
    const idLine = lines.find((l) => l.startsWith("id: "))!;
    expect(idLine).toBe('id: foodata: {"injected":true}');
    // only one data line must exist
    const dataLines = lines.filter((l) => l.startsWith("data: "));
    expect(dataLines).toHaveLength(1);
  });

  test('event type field is always "assistant_event"', () => {
    const frame = formatSseFrame(baseEvent);
    expect(frame.startsWith("event: assistant_event\n")).toBe(true);
  });

  test("frame ends with double newline", () => {
    const frame = formatSseFrame(baseEvent);
    expect(frame.endsWith("\n\n")).toBe(true);
  });

  test("seq lands in the JSON payload (envelope) when set, never in SSE id", () => {
    const event: AssistantEventEnvelope = {
      ...baseEvent,
      id: "uuid-event-id",
      seq: 42,
    };
    const frame = formatSseFrame(event);
    // SSE wire id is always the UUID -- replay cursor is decoupled from
    // the SSE protocol and lives on the envelope only.
    const idLine = frame.split("\n").find((l) => l.startsWith("id: "))!;
    expect(idLine).toBe("id: uuid-event-id");
    // seq is on the envelope; consumers read it from the JSON payload.
    expect(frame).toContain('"seq":42');
  });
});

// ── Heartbeat tests ───────────────────────────────────────────────────────────

describe("formatSseHeartbeat", () => {
  test("returns a SSE comment line followed by blank line", () => {
    const hb = formatSseHeartbeat();
    expect(hb).toBe(": heartbeat\n\n");
  });

  test("starts with colon (SSE comment marker)", () => {
    expect(formatSseHeartbeat().startsWith(":")).toBe(true);
  });
});

// ── Helpers ──────────────────────────────────────────────────────────────────

// ── buildAssistantEvent factory ───────────────────────────────────────────────

describe("buildAssistantEvent", () => {
  test("returns event with correct shape", () => {
    const msg: AssistantEvent = {
      type: "assistant_text_delta",
      conversationId: "sess_1",
      text: "hi",
    };
    const event = buildAssistantEvent(msg, "sess_1");

    expect(typeof event.id).toBe("string");
    expect(event.id.length).toBeGreaterThan(0);
    expect(event.conversationId).toBe("sess_1");
    expect(event.message).toBe(msg);
    expect(typeof event.emittedAt).toBe("string");
    expect(new Date(event.emittedAt).toISOString()).toBe(event.emittedAt);
  });

  test("generates unique ids for each call", () => {
    const msg: AssistantEvent = { type: "message_complete" };
    const a = buildAssistantEvent(msg);
    const b = buildAssistantEvent(msg);
    expect(a.id).not.toBe(b.id);
  });

  test("conversationId is undefined when omitted", () => {
    const msg: AssistantEvent = { type: "message_complete" };
    const event = buildAssistantEvent(msg);
    expect(event.conversationId).toBeUndefined();
  });
});

// ── Hub integration (mimics what DaemonServer.publishAssistantEvent does) ────

describe("daemon send → one mirrored assistant event", () => {
  test("publishing a single event to the hub delivers exactly one event", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });

    const msg: AssistantEvent = {
      type: "assistant_text_delta",
      conversationId: "sess_a",
      text: "hello",
    };
    const event = buildAssistantEvent(msg, "sess_a");
    await hub.publish(event);

    expect(received).toHaveLength(1);
    expect(received[0].conversationId).toBe("sess_a");
    expect(received[0].message.type).toBe("assistant_text_delta");
  });

  test("conversationId falls back to explicit parameter when message lacks it", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });

    const msg: AssistantEvent = { type: "message_complete" }; // no conversationId field
    const event = buildAssistantEvent(msg, "sess_explicit");

    await hub.publish(event);

    expect(received).toHaveLength(1);
    expect(received[0].conversationId).toBe("sess_explicit");
  });
});

describe("daemon broadcast → one mirrored event per message (not per socket)", () => {
  test("one broadcast publish produces exactly one hub event regardless of subscriber count", async () => {
    const hub = new AssistantEventHub();
    const received: AssistantEventEnvelope[] = [];

    // Two subscribers (simulating two wire clients)
    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });
    hub.subscribe({
      type: "process",
      callback: (e) => {
        received.push(e);
      },
    });

    // Simulate broadcast: server calls publishAssistantEvent once
    const msg: AssistantEvent = {
      type: "message_complete",
      conversationId: "sess_b",
    };
    const event = buildAssistantEvent(msg, "sess_b");
    await hub.publish(event);

    // Both hub subscribers receive it (fanout), but only ONE event was published
    expect(received).toHaveLength(2); // two subscribers, each gets one delivery
  });

  test("broadcast publishes once; single send publishes once — not additive", async () => {
    const hub = new AssistantEventHub();
    const publishedEvents: AssistantEventEnvelope[] = [];

    hub.subscribe({
      type: "process",
      callback: (e) => {
        publishedEvents.push(e);
      },
    });

    const msgA: AssistantEvent = {
      type: "assistant_text_delta",
      conversationId: "s1",
      text: "a",
    };
    const msgB: AssistantEvent = {
      type: "message_complete",
      conversationId: "s1",
    };

    // Simulate: one broadcast + one single send
    await hub.publish(buildAssistantEvent(msgA, "s1"));
    await hub.publish(buildAssistantEvent(msgB, "s1"));

    expect(publishedEvents).toHaveLength(2);
    expect(publishedEvents[0].message.type).toBe("assistant_text_delta");
    expect(publishedEvents[1].message.type).toBe("message_complete");
  });
});
