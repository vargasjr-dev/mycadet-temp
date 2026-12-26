import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useHostTransfers } from "../../__tests__/helpers/host-transfers.js";
import { HostTransferProxy } from "../../daemon/host-transfer-proxy.js";
import { initializeDb } from "../../persistence/db-init.js";
import { assistantEventHub } from "../assistant-event-hub.js";
import { get } from "../pending-interactions.js";
import { BadRequestError, ForbiddenError } from "./errors.js";
import { ROUTES } from "./host-transfer-routes.js";

await initializeDb();
const host = useHostTransfers();
const data = Buffer.from("data");
const sha256 = createHash("sha256").update(data).digest("hex");
const owner = {
  "x-cadet-client-id": "client-A",
  "x-cadet-actor-principal-id": "actor-1",
};
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-transfer-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

for (const method of ["GET", "PUT", "POST"] as const) {
  describe("host transfer " + method, () => {
    const route = ROUTES.find((r) => r.method === method)!;
    async function start(targeted = true) {
      if (targeted) {
        host.connect();
      }
      const sourcePath = join(dir, "source");
      const destPath = join(dir, "dest");
      writeFileSync(sourcePath, data);
      const input = {
        sourcePath,
        destPath,
        overwrite: false,
        conversationId: "conv-1",
        targetClientId: targeted ? "client-A" : undefined,
      };
      const proxy = HostTransferProxy.instance;
      const actor = targeted ? "actor-1" : undefined;
      const pending =
        method === "PUT"
          ? proxy.requestToSandbox(input, undefined, actor)
          : proxy.requestToHost(input, undefined, actor);
      const { transferId, requestId } = await host.waitForRequest(pending);
      function submit(headers: Record<string, string>) {
        if (method === "POST") {
          return route.handler({
            headers,
            body: { requestId, bytesWritten: data.length },
          });
        }
        const pathParams = { transferId };
        if (method === "GET") {
          return route.handler({ headers, pathParams });
        }
        return route.handler({
          pathParams,
          headers: { "x-transfer-sha256": sha256, ...headers },
          rawBody: data,
        });
      }
      async function accept(headers: Record<string, string>) {
        const response = await submit(headers);
        if (method === "GET") {
          expect(response).toEqual(new Uint8Array(data));
          expect(
            route.responseHeaders?.({ pathParams: { transferId } }),
          ).toMatchObject({
            "Content-Length": String(data.length),
            "X-Transfer-SHA256": sha256,
          });
          expect(proxy.hasPendingTransfer(transferId)).toBe(false);
          proxy.resolveTransferResult(requestId, {
            isError: false,
            bytesWritten: data.length,
          });
        } else {
          expect(response).toEqual({ accepted: true });
          if (method === "PUT") {
            expect(readFileSync(destPath)).toEqual(data);
          }
        }
        expect((await pending).isError).toBe(false);
        expect(get(requestId)).toBeUndefined();
      }
      return { submit, accept, requestId, transferId, destPath, pending };
    }

    if (method === "POST") {
      test("ignores a client header for an untargeted transfer", async () => {
        const transfer = await start(false);
        await transfer.accept({ "x-cadet-client-id": "client-B" });
      });
      test("rejects a result from a replacement connection with the same identity", async () => {
        const transfer = await start();
        assistantEventHub.disposeClient("client-A");
        host.connect();
        await expect(transfer.submit(owner)).rejects.toThrow(ForbiddenError);
        expect(get(transfer.requestId)).toBeDefined();
        HostTransferProxy.instance.cancel(transfer.requestId);
        expect((await transfer.pending).isError).toBe(true);
      });
    } else {
      test("accepts the owner after the desktop disconnects", async () => {
        const transfer = await start();
        assistantEventHub.disposeClient("client-A");
        await transfer.accept(owner);
      });
    }
    if (method === "PUT") {
      test("a checksum mismatch leaves the destination untouched and permits a retry", async () => {
        const transfer = await start();
        await expect(
          transfer.submit({ ...owner, "x-transfer-sha256": "wrong" }),
        ).rejects.toThrow(BadRequestError);
        expect(existsSync(transfer.destPath)).toBe(false);
        await transfer.accept(owner);
      });
    }
    test("trims both identity headers", async () => {
      const transfer = await start();
      await transfer.accept({
        "x-cadet-client-id": "  client-A  ",
        "x-cadet-actor-principal-id": "  actor-1  ",
      });
    });
    test("accepts untargeted transfers without identity headers", async () => {
      const transfer = await start(false);
      await transfer.accept({});
    });
    for (const [reason, headers, error] of [
      ["missing client", {}, BadRequestError],
      [
        "wrong client",
        { ...owner, "x-cadet-client-id": "client-B" },
        ForbiddenError,
      ],
      ["missing actor", { "x-cadet-client-id": "client-A" }, ForbiddenError],
      [
        "wrong actor",
        { ...owner, "x-cadet-actor-principal-id": "actor-2" },
        ForbiddenError,
      ],
    ] as const) {
      test(
        "rejects " + reason + " and leaves the transfer available to its owner",
        async () => {
          const transfer = await start();
          await expect(transfer.submit(headers)).rejects.toThrow(error);
          expect(get(transfer.requestId)).toBeDefined();
          expect(
            HostTransferProxy.instance.hasPendingTransfer(transfer.transferId),
          ).toBe(true);
          expect(existsSync(transfer.destPath)).toBe(false);
          await transfer.accept(owner);
        },
      );
    }
  });
}
