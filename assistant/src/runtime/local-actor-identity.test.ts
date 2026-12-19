/**
 * Tests for the local-actor-identity module's decidable-principal resolution.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import * as env from "../config/env.js";
import { __resetGuardianDeliveryCacheForTest } from "../contacts/guardian-delivery-reader.js";
import * as gateway from "../ipc/gateway-client.js";
import { DAEMON_INTERNAL_ASSISTANT_ID } from "./assistant-scope.js";
import { CURRENT_POLICY_EPOCH } from "./auth/policy.js";
import { resolveScopeProfile } from "./auth/scopes.js";
import {
  buildLocalAuthContext,
  findLocalGuardianPrincipalId,
  resolveActorPrincipalIdForLocalGuardian,
  resolveDecidableGuardianPrincipalId,
} from "./local-actor-identity.js";

const METHOD = "resolve_guardian_delivery";

const cadetGuardian = {
  channelType: "cadet",
  contactId: "contact-1",
  address: "self",
  status: "active",
  principalId: "principal-abc",
} satisfies GuardianDelivery;

let guardians: GuardianDelivery[] | undefined;
let reads = 0;
beforeEach(() => {
  __resetGuardianDeliveryCacheForTest();
  guardians = undefined;
  reads = 0;
  spyOn(gateway, "ipcCall").mockImplementation(async (method) => {
    if (method !== METHOD) {
      return undefined;
    }
    reads++;
    return { guardians };
  });
});
afterEach(() => {
  mock.restore();
  __resetGuardianDeliveryCacheForTest();
});

describe("resolveDecidableGuardianPrincipalId", () => {
  test("a present binding principal is returned without an anchor read", async () => {
    expect(await resolveDecidableGuardianPrincipalId("binding-1")).toBe(
      "binding-1",
    );
    expect(reads).toBe(0);
  });

  test("a null binding principal adopts the cadet anchor principal", async () => {
    guardians = [cadetGuardian];

    expect(await resolveDecidableGuardianPrincipalId(null)).toBe(
      "principal-abc",
    );
  });

  test("an empty-string binding principal is unresolved, never returned", async () => {
    guardians = [cadetGuardian];

    expect(await resolveDecidableGuardianPrincipalId("")).toBe("principal-abc");
  });

  test("unresolvable everywhere → undefined (caller fails closed)", async () => {
    expect(await resolveDecidableGuardianPrincipalId(null)).toBeUndefined();
  });
});

describe("buildLocalAuthContext", () => {
  test("produces correct subject pattern", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.subject).toBe("local:self:session-abc");
  });

  test("sets principalType to local", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.principalType).toBe("local");
  });

  test("uses DAEMON_INTERNAL_ASSISTANT_ID for assistantId", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.assistantId).toBe(DAEMON_INTERNAL_ASSISTANT_ID);
    expect(ctx.assistantId).toBe("self");
  });

  test("includes conversationId from argument", () => {
    const ctx = buildLocalAuthContext("my-session-123");
    expect(ctx.conversationId).toBe("my-session-123");
  });

  test("uses local_v1 scope profile", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.scopeProfile).toBe("local_v1");
  });

  test("resolves scopes from local_v1 profile", () => {
    const ctx = buildLocalAuthContext("session-abc");
    const expectedScopes = resolveScopeProfile("local_v1");
    expect(ctx.scopes).toBe(expectedScopes);
    expect(ctx.scopes.has("local.all")).toBe(true);
  });

  test("uses current policy epoch", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.policyEpoch).toBe(CURRENT_POLICY_EPOCH);
  });

  test("does not set actorPrincipalId", () => {
    const ctx = buildLocalAuthContext("session-abc");
    expect(ctx.actorPrincipalId).toBeUndefined();
  });

  test("matches AuthContext shape from HTTP JWT-derived contexts", () => {
    const ctx = buildLocalAuthContext("session-xyz");

    // Verify all required AuthContext fields are present
    expect(typeof ctx.subject).toBe("string");
    expect(typeof ctx.principalType).toBe("string");
    expect(typeof ctx.assistantId).toBe("string");
    expect(typeof ctx.scopeProfile).toBe("string");
    expect(typeof ctx.policyEpoch).toBe("number");
    expect(ctx.scopes).toBeDefined();
    expect(typeof ctx.scopes.has).toBe("function");
  });

  test("different conversation IDs produce different subjects", () => {
    const ctx1 = buildLocalAuthContext("session-1");
    const ctx2 = buildLocalAuthContext("session-2");
    expect(ctx1.subject).not.toBe(ctx2.subject);
    expect(ctx1.conversationId).not.toBe(ctx2.conversationId);
  });
});

describe("local guardian principal lookup — cache bypass", () => {
  beforeEach(() => {
    spyOn(env, "isHttpAuthDisabled").mockReturnValue(true);
    guardians = [];
  });
  test("reads the cache by default", async () => {
    guardians = [cadetGuardian];
    expect(await findLocalGuardianPrincipalId()).toBe(
      cadetGuardian.principalId,
    );
    guardians = [];
    expect(await findLocalGuardianPrincipalId()).toBe(
      cadetGuardian.principalId,
    );
    expect(reads).toBe(1);
  });
  test("forceRefresh sees a binding added after an empty read", async () => {
    expect(await findLocalGuardianPrincipalId()).toBeUndefined();
    guardians = [cadetGuardian];
    expect(await findLocalGuardianPrincipalId()).toBeUndefined();
    expect(await findLocalGuardianPrincipalId({ forceRefresh: true })).toBe(
      cadetGuardian.principalId,
    );
    expect(reads).toBe(2);
  });
  test("resolveActorPrincipalIdForLocalGuardian threads forceRefresh through", async () => {
    expect(
      await resolveActorPrincipalIdForLocalGuardian("dev-bypass"),
    ).toBeUndefined();
    guardians = [cadetGuardian];
    expect(
      await resolveActorPrincipalIdForLocalGuardian("dev-bypass", {
        forceRefresh: true,
      }),
    ).toBe(cadetGuardian.principalId);
    expect(reads).toBe(2);
  });
  test("a non-dev-bypass principal passes through without any lookup", async () => {
    expect(
      await resolveActorPrincipalIdForLocalGuardian("actor-123", {
        forceRefresh: true,
      }),
    ).toBe("actor-123");
    expect(reads).toBe(0);
  });
});
