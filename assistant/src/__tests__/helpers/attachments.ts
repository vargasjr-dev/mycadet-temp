import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, spyOn } from "bun:test";

import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { attachments } from "../../persistence/schema/conversations.js";
const fs = await import("node:fs");

/** Store real file-backed attachments. A null buffer models a lost file. */
export async function useAttachments() {
  await initializeDb();
  let directory: string;
  let restore: (() => void) | undefined;
  beforeEach(() => {
    directory = fs.mkdtempSync(join(tmpdir(), "send-attachments-"));
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
    getDb().delete(attachments).run();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    storeHolds(contents: Record<string, Buffer | null>) {
      for (const [id, bytes] of Object.entries(contents)) {
        const filePath = join(directory, id);
        if (bytes) {
          fs.writeFileSync(filePath, bytes);
        }
        getDb()
          .insert(attachments)
          .values({
            id,
            filePath,
            originalFilename: id,
            mimeType: "application/octet-stream",
            sizeBytes: bytes?.length ?? 0,
            kind: "document",
            createdAt: Date.now(),
            dataBase64: "",
          })
          .run();
      }
    },
    watchReads(id: string) {
      const read = spyOn(fs, "readFileSync");
      restore = () => read.mockRestore();
      return () =>
        read.mock.calls.filter(([path]) => path === join(directory, id)).length;
    },
  };
}
