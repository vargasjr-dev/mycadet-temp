import assert from "node:assert/strict";
/**
 * Unit tests for the daemon `contacts_record_prompt` route.
 *
 * The route is the parked half of a guardian-confirmed contact write: it
 * broadcasts the proposal and waits. It must never write, and the promise it
 * parks must be resolvable only by the gateway's `resolve_contact_prompt`
 * callback, which is what keeps an unattended assistant from changing the
 * contact graph.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { setBroadcastOverrideForTesting } from "../assistant-event-hub.js";
import { resolveGuardianForm } from "../guardian-form-registry.js";

type Broadcast = Record<string, unknown>;

let broadcasts: Broadcast[] = [];

const broadcastMock = mock((message: Broadcast) => {
  broadcasts.push(message);
});

setBroadcastOverrideForTesting(broadcastMock);

const {
  CONTACT_PROMPT_ROUTES,
  CONTACT_ADDRESS_FORM_KIND,
  CONTACT_RECORD_FORM_KIND,
} = await import("./contact-prompt-routes.js");

function routeFor(operationId: string) {
  const route = CONTACT_PROMPT_ROUTES.find(
    (r) => r.operationId === operationId,
  );
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return route;
}

const recordPrompt = routeFor("contacts_record_prompt");
const resolvePrompt = routeFor("resolve_contact_prompt");
const claimPrompt = routeFor("contact_prompt_claim");

/** The broadcast for the only prompt parked so far. */
function parkedRequestId(): string {
  const message = broadcasts.find((b) => b.type === "contact_record_request");
  expect(message).toBeDefined();
  assert(typeof message?.requestId === "string");
  return message.requestId;
}

describe("contacts_record_prompt", () => {
  beforeEach(() => {
    broadcasts = [];
    broadcastMock.mockClear();
  });

  test("broadcasts the proposal and stays parked until the guardian answers", async () => {
    const pending = recordPrompt.handler({
      body: {
        operation: "create",
        displayName: "Alice",
        notes: "Dentist",
        label: "Add a contact",
      },
    });

    // Settled only by the gateway callback: a bare await here would hang.
    let settled = false;
    assert(pending instanceof Promise);
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    const message = broadcasts.find((b) => b.type === "contact_record_request");
    expect(message).toBeDefined();
    expect(message!.operation).toBe("create");
    expect(message!.displayName).toBe("Alice");
    expect(message!.notes).toBe("Dentist");
    expect(message!.label).toBe("Add a contact");
    expect(typeof message!.requestId).toBe("string");

    resolvePrompt.handler({
      body: { requestId: parkedRequestId(), contactId: "ct_new" },
    });

    expect(await pending).toEqual({ ok: true, contactId: "ct_new" });

    // Every client saw this form, so every client is told it is over.
    expect(
      broadcasts.find((b) => b.type === "contact_form_closed"),
    ).toMatchObject({ reason: "answered" });
  });

  test("a dismissal closes the form on the clients that did not dismiss it", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice" },
    });
    const requestId = parkedRequestId();

    resolvePrompt.handler({
      body: { requestId, error: "Cancelled by user" },
    });
    await pending;

    expect(
      broadcasts.find((b) => b.type === "contact_form_closed"),
    ).toMatchObject({ requestId, reason: "cancelled" });
  });

  test("carries the gateway's error back to the caller", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "delete", contactId: "ct_1" },
    });

    resolvePrompt.handler({
      body: { requestId: parkedRequestId(), error: "Cancelled by user" },
    });

    expect(await pending).toEqual({ ok: false, error: "Cancelled by user" });
  });

  test("update, delete and merge require a contact id, and broadcast nothing without one", async () => {
    for (const operation of ["update", "delete", "merge"]) {
      broadcasts = [];
      const result = jsonObjectSchema.parse(
        await recordPrompt.handler({
          body: { operation, displayName: "Alice" },
        }),
      );

      expect(result.ok).toBe(false);
      expect(result.error).toBe(`contactId is required to ${operation}`);
      expect(broadcasts).toHaveLength(0);
    }
  });

  test("rejects an operation outside create/update/delete/merge", async () => {
    expect(() =>
      recordPrompt.handler({ body: { operation: "promote" } }),
    ).toThrow();
    expect(broadcasts).toHaveLength(0);
  });

  test("a merge broadcasts the survivor and the contact being absorbed", async () => {
    const donorChannels = [{ type: "email", address: "bob@example.com" }];
    const pending = recordPrompt.handler({
      body: {
        operation: "merge",
        contactId: "ct_survivor",
        currentDisplayName: "Alice",
        donorContactId: "ct_donor",
        donorDisplayName: "Bob",
        donorChannels,
      },
    });

    const message = broadcasts.find((b) => b.type === "contact_record_request");
    expect(message).toMatchObject({
      operation: "merge",
      contactId: "ct_survivor",
      donorContactId: "ct_donor",
      donorDisplayName: "Bob",
      donorChannels,
    });

    resolvePrompt.handler({
      body: { requestId: parkedRequestId(), contactId: "ct_survivor" },
    });
    expect(await pending).toEqual({ ok: true, contactId: "ct_survivor" });
  });

  test("a merge without a donor is refused, and broadcasts nothing", async () => {
    const result = jsonObjectSchema.parse(
      await recordPrompt.handler({
        body: { operation: "merge", contactId: "ct_survivor" },
      }),
    );

    expect(result).toEqual({
      ok: false,
      error: "donorContactId is required to merge",
    });
    expect(broadcasts).toHaveLength(0);
  });

  test("a contact cannot be merged into itself", async () => {
    const result = jsonObjectSchema.parse(
      await recordPrompt.handler({
        body: {
          operation: "merge",
          contactId: "ct_1",
          donorContactId: "ct_1",
        },
      }),
    );

    expect(result).toEqual({
      ok: false,
      error: "Cannot merge a contact with itself",
    });
    expect(broadcasts).toHaveLength(0);
  });

  test("only the first claim on a form is granted", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice" },
    });
    const requestId = parkedRequestId();

    // Two clients answering the same broadcast. The daemon holds the only
    // record of which forms are open, so it is what settles the race.
    // A granted claim carries the window its write has to report back in.
    expect(claimPrompt.handler({ body: { requestId } })).toMatchObject({
      claimed: true,
      settleMs: expect.any(Number),
    });
    expect(claimPrompt.handler({ body: { requestId } })).toEqual({
      claimed: false,
      reason: "already_claimed",
    });

    resolvePrompt.handler({ body: { requestId, contactId: "ct_new" } });
    await pending;
  });

  test("a claim on a form nobody is waiting on is refused as unknown", () => {
    expect(
      claimPrompt.handler({ body: { requestId: "never-parked" } }),
    ).toEqual({
      claimed: false,
      reason: "unknown",
    });
  });

  test("a resolved form can no longer be claimed", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice" },
    });
    const requestId = parkedRequestId();

    claimPrompt.handler({ body: { requestId } });
    resolvePrompt.handler({ body: { requestId, contactId: "ct_new" } });
    await pending;

    // The entry is gone once the call it was holding has returned, so a late
    // submission has nothing to write for.
    expect(claimPrompt.handler({ body: { requestId } })).toEqual({
      claimed: false,
      reason: "unknown",
    });
  });

  test("the caller's timeout is what closes the form", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice", timeoutMs: 60 },
    });
    const requestId = parkedRequestId();

    // A form that outlived the command that opened it could still be answered,
    // writing something the caller was already told had failed.
    expect(await pending).toEqual({ ok: false, error: "Prompt timed out" });

    // And it is gone, so a late answer has nothing to claim.
    expect(claimPrompt.handler({ body: { requestId } })).toEqual({
      claimed: false,
      reason: "unknown",
    });

    // Clients are told, so the card comes down rather than offering to submit
    // an answer that would now be refused.
    expect(
      broadcasts.find((b) => b.type === "contact_form_closed"),
    ).toMatchObject({ requestId, reason: "timed_out" });
  });

  test("claiming a form stops its deadline, so a slow write is not reported as a timeout", async () => {
    const pending = recordPrompt.handler({
      body: { operation: "delete", contactId: "ct_1", timeoutMs: 60 },
    });
    const requestId = parkedRequestId();

    // Somebody answered right at the deadline and the write is in flight. The
    // original timer firing now would tell the caller nothing happened while
    // the delete went on to commit.
    expect(claimPrompt.handler({ body: { requestId } })).toMatchObject({
      claimed: true,
    });

    let settled = false;
    assert(pending instanceof Promise);
    void pending.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(settled).toBe(false);
    expect(broadcasts.some((b) => b.type === "contact_form_closed")).toBe(
      false,
    );

    resolvePrompt.handler({ body: { requestId, contactId: "ct_1" } });
    expect(await pending).toEqual({ ok: true, contactId: "ct_1" });
  });

  test("a second form is refused rather than replacing the first", async () => {
    const first = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice" },
    });
    const firstRequestId = parkedRequestId();

    // A client shows one contact form at a time, so a second broadcast would
    // take the first's card away and leave its command waiting on a form
    // nobody can answer.
    const second = jsonObjectSchema.parse(
      await recordPrompt.handler({
        body: { operation: "create", displayName: "Bob" },
      }),
    );

    expect(second.ok).toBe(false);
    expect(String(second.error)).toContain("already open");
    expect(
      broadcasts.filter((b) => b.type === "contact_record_request"),
    ).toHaveLength(1);

    resolvePrompt.handler({
      body: { requestId: firstRequestId, contactId: "ct_new" },
    });
    await first;
  });

  test("a form that has been answered does not block the next one", async () => {
    const first = recordPrompt.handler({
      body: { operation: "create", displayName: "Alice" },
    });
    const firstRequestId = parkedRequestId();
    claimPrompt.handler({ body: { requestId: firstRequestId } });

    // Claimed means somebody answered it; its write is on its way and the
    // guardian's card is done. The next command should not be refused.
    const second = recordPrompt.handler({
      body: { operation: "create", displayName: "Bob" },
    });

    expect(
      broadcasts.filter((b) => b.type === "contact_record_request"),
    ).toHaveLength(2);

    resolvePrompt.handler({
      body: { requestId: firstRequestId, contactId: "ct_new" },
    });
    await first;
    const secondPrompt = broadcasts.filter(
      (b) => b.type === "contact_record_request",
    )[1];
    assert(typeof secondPrompt?.requestId === "string");
    const secondId = secondPrompt.requestId;
    resolvePrompt.handler({ body: { requestId: secondId, contactId: "ct_2" } });
    await second;
  });

  test("a resolve for an unknown request is ignored", () => {
    expect(
      resolvePrompt.handler({
        body: { requestId: "never-parked", contactId: "ct_x" },
      }),
    ).toEqual({ resolved: false });
  });
});

/**
 * Pins the contact form kinds the daemon opens its forms under.
 *
 * The gateway names these same strings when it claims a form, and a claim
 * naming a different kind is rejected. Nothing at compile time links the two
 * packages, so a rename on one side alone would show up only as contact forms
 * failing to submit. The gateway has the matching test; both must be edited
 * together for a rename to land.
 */
describe("contact form kinds", () => {
  test("match the strings the gateway claims under", () => {
    expect(CONTACT_ADDRESS_FORM_KIND).toBe("contacts.address");
    expect(CONTACT_RECORD_FORM_KIND).toBe("contacts.record");
  });
});

const capturedStringSchema = z.string();

const addressPrompt = routeFor("contacts_prompt");
const promptFlags = routeFor("contact_prompt_flags");

/** The broadcast for the only prompt parked so far. */
function parkedRequest(): Broadcast {
  const message = broadcasts.find((b) => b.type === "contact_request");
  expect(message).toBeDefined();
  return message!;
}

/** Settle the parked form so the test's pending call returns. */
async function settle(pending: unknown, requestId: string) {
  assert(pending instanceof Promise);
  resolvePrompt.handler({ body: { requestId, contactId: "ct_1" } });
  await pending;
}

describe("contacts_prompt binding target", () => {
  beforeEach(() => {
    // A parked form outlives the test that opened it, and the handlers refuse
    // to open a second one of the same kind, so each test starts by settling
    // whatever the previous one left waiting.
    for (const broadcast of broadcasts) {
      if (typeof broadcast.requestId === "string") {
        resolveGuardianForm(broadcast.requestId, {
          ok: false,
          error: "test cleanup",
        });
      }
    }
    broadcasts = [];
    broadcastMock.mockClear();
  });

  test("broadcasts the target contact and its name", async () => {
    const pending = addressPrompt.handler({
      body: {
        channel: "email",
        contactId: "ct_1",
        contactDisplayName: "Alice",
      },
    });

    const message = parkedRequest();
    expect(message.contactId).toBe("ct_1");
    expect(message.contactDisplayName).toBe("Alice");
    expect(message.displayName).toBeUndefined();
    expect(message.notes).toBeUndefined();

    await settle(pending, capturedStringSchema.parse(message.requestId));
  });

  test("broadcasts a proposed name and notes for a contact to create", async () => {
    const pending = addressPrompt.handler({
      body: { channel: "email", displayName: "Bob", notes: "Plumber" },
    });

    const message = parkedRequest();
    expect(message.displayName).toBe("Bob");
    expect(message.notes).toBe("Plumber");
    expect(message.contactId).toBeUndefined();

    await settle(pending, capturedStringSchema.parse(message.requestId));
  });

  test("a plain prompt carries no target at all", async () => {
    const pending = addressPrompt.handler({
      body: { channel: "email" },
    });

    const message = parkedRequest();
    for (const key of [
      "contactId",
      "contactDisplayName",
      "displayName",
      "notes",
    ]) {
      expect(message[key]).toBeUndefined();
    }

    // And the gateway reads back only the verify flag, so an untargeted
    // submission still resolves by address the way it always has.
    expect(
      promptFlags.handler({ body: { requestId: message.requestId } }),
    ).toEqual({ known: true, verify: false });

    await settle(pending, capturedStringSchema.parse(message.requestId));
  });

  test("the gateway reads the target back off the parked form", async () => {
    const pending = addressPrompt.handler({
      body: { channel: "email", contactId: "ct_1", verify: true },
    });
    const requestId = capturedStringSchema.parse(parkedRequest().requestId);

    // Read from the daemon rather than the submission, so a client that
    // predates the field still binds where the command said.
    expect(promptFlags.handler({ body: { requestId } })).toEqual({
      known: true,
      verify: true,
      contactId: "ct_1",
    });

    await settle(pending, requestId);
  });

  test("the proposed name and notes are parked too", async () => {
    const pending = addressPrompt.handler({
      body: { channel: "email", displayName: "Bob", notes: "Plumber" },
    });
    const requestId = capturedStringSchema.parse(parkedRequest().requestId);

    expect(promptFlags.handler({ body: { requestId } })).toEqual({
      known: true,
      verify: false,
      displayName: "Bob",
      notes: "Plumber",
    });

    await settle(pending, requestId);
  });

  test("a form this process never parked reads back as unknown", () => {
    // A restart between the gateway's claim and this read leaves the target
    // unreadable rather than absent, and the gateway refuses the write rather
    // than resolving the address itself.
    expect(promptFlags.handler({ body: { requestId: "req-gone" } })).toEqual({
      known: false,
      verify: false,
    });
  });

  test("naming a contact and proposing a new one is refused, and opens no form", async () => {
    const result = jsonObjectSchema.parse(
      await addressPrompt.handler({
        body: { channel: "email", contactId: "ct_1", displayName: "Bob" },
      }),
    );

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("contactId");
    expect(String(result.error)).toContain("displayName");
    expect(broadcasts).toHaveLength(0);
  });

  test("a second address form is refused while one is unanswered", async () => {
    // Clients hold one contact card, so a second broadcast would replace the
    // first and strand the command parked on it.
    void addressPrompt.handler({ body: { channel: "email" } });
    expect(broadcasts).toHaveLength(1);

    const result = jsonObjectSchema.parse(
      await addressPrompt.handler({
        body: { channel: "phone" },
      }),
    );

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain(
      "Another contact form is already open",
    );
    expect(broadcasts).toHaveLength(1);
  });

  test("a pending record form does not block an address form", async () => {
    // Clients hold the two contact cards in separate slots and render both, so
    // only a second card of the same kind replaces one.
    const recordPrompt = routeFor("contacts_record_prompt");
    void recordPrompt.handler({
      body: { operation: "delete", contactId: "ct_9" },
    });

    const result = await Promise.race([
      addressPrompt.handler({ body: { channel: "email" } }),
      new Promise((resolve) => setTimeout(() => resolve("parked"), 50)),
    ]);

    // Parking is the success signal here: a refusal would settle immediately.
    expect(result).toBe("parked");
    expect(broadcasts.filter((b) => b.type === "contact_request")).toHaveLength(
      1,
    );
  });

  test("naming a contact and proposing notes is refused, and opens no form", async () => {
    // A targeted bind writes no record, so notes riding along would be
    // reported as saved and dropped.
    const result = jsonObjectSchema.parse(
      await addressPrompt.handler({
        body: { channel: "email", contactId: "ct_1", notes: "Met at the talk" },
      }),
    );

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("contactId");
    expect(String(result.error)).toContain("notes");
    expect(broadcasts).toHaveLength(0);
  });
});
