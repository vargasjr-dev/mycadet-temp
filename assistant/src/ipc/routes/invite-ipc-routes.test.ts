import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import { initializeDb } from "../../persistence/db-init.js";
import { ROUTES as contactRoutes } from "../../runtime/routes/contact-routes.js";
import { INVITE_IPC_METHODS } from "./invite-ipc-routes.js";
import { routeDefinitionsToIpcMethods } from "./route-adapter.js";

useMemorySecureKeys();
await initializeDb();

describe("invite IPC surface", () => {
  test("only exposes presentation to the gateway", () => {
    expect(Object.keys(INVITE_IPC_METHODS)).toEqual([
      "invites_compose_presentation",
    ]);
  });

  test("keeps presentation out of HTTP routes and gateway proxy discovery", async () => {
    expect(contactRoutes.map((r) => r.operationId)).not.toContain(
      "invites_compose_presentation",
    );
    const ipcMethods = routeDefinitionsToIpcMethods(contactRoutes);
    const meta = ipcMethods.find((r) => r.operationId === "get_route_schema");
    expect(meta).toBeDefined();
    const schema = z
      .array(z.looseObject({ operationId: z.string() }))
      .parse(await meta!.handler({}));
    expect(schema.map((e) => e.operationId)).not.toContain(
      "invites_compose_presentation",
    );
  });
});

describe("invites_compose_presentation", () => {
  test("returns an { invite } envelope preserving the one-time mint payload", async () => {
    const result = z.looseObject({ invite: jsonObjectSchema }).parse(
      await INVITE_IPC_METHODS.invites_compose_presentation({
        body: {
          contactId: "ct-1",
          invite: {
            id: "inv-1",
            sourceChannel: "phone",
            friendName: "Sam Example",
            voiceCode: "123456",
          },
        },
      }),
    );

    expect(result.invite.id).toBe("inv-1");
    expect(result.invite.voiceCode).toBe("123456");
    expect(result.invite.friendName).toBe("Sam Example");
  });

  test("rejects a payload without an invite object", async () => {
    await expect(
      Promise.resolve(
        INVITE_IPC_METHODS.invites_compose_presentation({
          body: { contactId: "ct-1" },
        }),
      ),
    ).rejects.toThrow();
  });
});
