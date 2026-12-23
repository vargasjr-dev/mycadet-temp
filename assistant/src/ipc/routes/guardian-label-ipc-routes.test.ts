import { beforeEach, describe, expect, test } from "bun:test";

import { useGuardianDeliveryRequests } from "../../__tests__/helpers/guardian-delivery-requests.js";
import { usePersonaFile } from "../../__tests__/helpers/persona-file.js";
import { getGuardianDelivery } from "../../contacts/guardian-delivery-reader.js";
import { initializeDb } from "../../persistence/db-init.js";
const setPersona = usePersonaFile("guardian.md");
useGuardianDeliveryRequests(() => [
  {
    channelType: "cadet",
    contactId: "guardian-contact",
    principalId: "test-user",
    address: "test-user",
    status: "active",
  },
]);
await initializeDb();
beforeEach(async () => {
  await getGuardianDelivery();
});
const { GUARDIAN_LABEL_IPC_METHODS, handleResolveGuardianLabel } =
  await import("./guardian-label-ipc-routes.js");
const { ROUTES: contactRoutes } =
  await import("../../runtime/routes/contact-routes.js");

describe("resolve_guardian_label", () => {
  beforeEach(() => {
    setPersona(null);
  });

  test("is reachable on the IPC surface by operationId", () => {
    expect(typeof GUARDIAN_LABEL_IPC_METHODS.resolve_guardian_label).toBe(
      "function",
    );
  });

  test("is NOT in the shared contact ROUTES array", () => {
    const sharedIds = new Set(contactRoutes.map((r) => r.operationId));
    expect(sharedIds.has("resolve_guardian_label")).toBe(false);
  });

  test("returns the persona preferred name when present", () => {
    setPersona("- Preferred name/reference: John\n");
    expect(
      handleResolveGuardianLabel({ body: { storedDisplayName: "Stored" } }),
    ).toEqual({ label: "John" });
  });

  test("falls back to the stored displayName when no preferred name is set", () => {
    setPersona("- Preferred name/reference:\n");
    expect(
      handleResolveGuardianLabel({ body: { storedDisplayName: "Stored" } }),
    ).toEqual({ label: "Stored" });
  });

  test("falls back to the default reference when neither is set", () => {
    expect(handleResolveGuardianLabel({ body: {} })).toEqual({
      label: "my human",
    });
    expect(
      handleResolveGuardianLabel({ body: { storedDisplayName: null } }),
    ).toEqual({ label: "my human" });
  });

  test("rejects a non-string storedDisplayName", () => {
    expect(() =>
      handleResolveGuardianLabel({ body: { storedDisplayName: 42 } }),
    ).toThrow();
  });
});
