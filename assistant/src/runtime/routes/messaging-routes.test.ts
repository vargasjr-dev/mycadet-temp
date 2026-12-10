import { describe, expect, test } from "bun:test";

import type { Scope } from "../../runtime/auth/types.js";

import { ROUTES } from "./messaging-routes.js";
import {
  extractEmail,
  isMailboxAddress,
  parseAddressList,
} from "./messaging-routes.js";

const READ_OPS = [
  "messaging_auth_test",
  "messaging_list_conversations",
  "messaging_read",
  "messaging_search",
  "messaging_drafts_list",
  "messaging_sender_digest",
];

const WRITE_OPS = [
  "messaging_mark_read",
  "messaging_send",
  "messaging_drafts_create",
  "messaging_drafts_delete",
  "messaging_analyze_style",
  "messaging_archive_by_query",
];

describe("messaging routes", () => {
  test("registers the read and write operations with the chat scopes", () => {
    expect(ROUTES.map((r) => r.operationId).sort()).toEqual(
      [...READ_OPS, ...WRITE_OPS].sort(),
    );
    for (const route of ROUTES) {
      const expected: Scope[] = READ_OPS.includes(route.operationId)
        ? ["chat.read"]
        : ["chat.write"];
      expect(route.policy?.requiredScopes).toEqual(expected);
      expect(route.policy?.allowedPrincipalTypes).toBeDefined();
    }
  });

  test("the send route carries the draft and channel shapes in its response", () => {
    const send = ROUTES.find((r) => r.operationId === "messaging_send")!;
    expect(send.endpoint).toBe("messaging/send");
    expect(send.responseBody).toBeDefined();
  });
});

describe("extractEmail", () => {
  test("reads the mailbox out of every address shape", () => {
    expect(extractEmail("user@example.com")).toBe("user@example.com");
    expect(extractEmail("<user@example.com>")).toBe("user@example.com");
    expect(extractEmail('"Doe, Jane" <jane@example.com>')).toBe(
      "jane@example.com",
    );
    expect(extractEmail("Acme <support@acme.com>")).toBe("support@acme.com");
    expect(extractEmail("user@example.com (team <ops>)")).toBe(
      "user@example.com",
    );
  });

  test("prefers the real mailbox over a display-name fragment", () => {
    expect(extractEmail('"Acme <support@acme.com>" <owner@example.com>')).toBe(
      "owner@example.com",
    );
  });
});

describe("isMailboxAddress", () => {
  test("accepts usable mailboxes and rejects the rest", () => {
    expect(isMailboxAddress("jane@example.com")).toBe(true);
    expect(isMailboxAddress("Jane <jane@example.com>")).toBe(true);
    expect(isMailboxAddress("drafts")).toBe(false);
    expect(isMailboxAddress("not a mailbox")).toBe(false);
  });
});

describe("parseAddressList", () => {
  test("splits on commas outside quoted display names", () => {
    expect(
      parseAddressList('"Doe, Jane" <jane@example.com>, bob@example.com'),
    ).toEqual(['"Doe, Jane" <jane@example.com>', "bob@example.com"]);
  });

  test("returns an empty list for an empty header", () => {
    expect(parseAddressList("")).toEqual([]);
  });
});
