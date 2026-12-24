import { beforeEach } from "bun:test";

import { credentialKey } from "../../security/credential-key.js";
import { mockHttp } from "../requests-mock.js";
import { jsonObjectSchema } from "./json-object-schema.js";
import { useMemorySecureKeys } from "./secure-keys.js";

/** Respond at the Bot API boundary, including Telegram's error envelope. */
export function useTelegramRequests(
  json: (method: string, body: Record<string, unknown>) => Promise<unknown>,
  multipart?: (method: string, body: FormData) => Promise<unknown>,
) {
  beforeEach(() => {
    useMemorySecureKeys({
      [credentialKey("telegram", "bot_token")]: "test-token",
    });
    mockHttp().on("api.telegram.org/bottest-token/", async ({ url, body }) => {
      const method = new URL(url).pathname.split("/").at(-1)!;
      try {
        const result =
          body instanceof FormData && multipart
            ? await multipart(method, body)
            : await json(method, jsonObjectSchema.parse(body));
        return Response.json({ ok: true, result });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !(
            "description" in error ||
            error.message.startsWith("Bad Request") ||
            error.message.startsWith("Forbidden")
          )
        ) {
          throw error;
        }
        const description =
          "description" in error ? error.description : error.message;
        return Response.json(
          { ok: false, description, error_code: 400 },
          { status: 400 },
        );
      }
    });
  });
}
