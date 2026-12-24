import { beforeEach, describe, expect, test } from "bun:test";

import { useClientPresence } from "../__tests__/helpers/client-presence.js";
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";
import {
  resolveCompletionVisibleInSourceNow,
  resolveVisibleInSourceNow,
} from "./resolve-visible-in-source.js";

const presence = useClientPresence();
const gateway = useGatewayRequests();
const conversationId = "conv-1";
let recipient: string | null;
useGuardianDeliveryRequests(() =>
  recipient === null
    ? null
    : recipient
      ? [
          {
            principalId: recipient,
            contactId: "contact",
            address: recipient,
            channelType: "cadet",
            status: "active",
          },
        ]
      : [],
);
beforeEach(() => {
  recipient = "guardian-1";
  presence.focusedConversationId = conversationId;
});
describe("resolveVisibleInSourceNow", () => {
  test("only the focused conversation is visible", () => {
    expect(resolveVisibleInSourceNow({ conversationId })).toBe(true);
    expect(resolveVisibleInSourceNow({ conversationId: "other" })).toBe(false);
  });
  test.each(["", undefined])("skips the presence read for %p", (id) => {
    expect(resolveVisibleInSourceNow({ conversationId: id })).toBe(false);
    expect(presence.reads).toEqual([]);
  });
  test("allows delivery when presence is unavailable", () => {
    presence.failWeb = true;
    expect(resolveVisibleInSourceNow({ conversationId })).toBe(false);
  });
});
describe("resolveCompletionVisibleInSourceNow", () => {
  test("counts only the recipient's attendance", async () => {
    expect(await resolveCompletionVisibleInSourceNow({ conversationId })).toBe(
      true,
    );
    presence.actorPrincipalId = "another";
    expect(await resolveCompletionVisibleInSourceNow({ conversationId })).toBe(
      false,
    );
  });
  test.each(["", null])(
    "skips unscoped presence when the gateway returns %p",
    async (id) => {
      recipient = id;
      expect(
        await resolveCompletionVisibleInSourceNow({ conversationId }),
      ).toBe(false);
      expect(presence.reads).toEqual([]);
    },
  );
  test("uses a supplied recipient without another lookup", async () => {
    presence.actorPrincipalId = "guardian-resolved";
    expect(
      await resolveCompletionVisibleInSourceNow({
        conversationId,
        actorPrincipalId: "guardian-resolved",
      }),
    ).toBe(true);
    expect(gateway.callCount("resolve_guardian_delivery")).toBe(0);
  });
  test("allows delivery if the presence read fails", async () => {
    presence.failWeb = true;
    expect(await resolveCompletionVisibleInSourceNow({ conversationId })).toBe(
      false,
    );
  });
});
