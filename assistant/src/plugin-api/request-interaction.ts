import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

const action = z.strictObject({ label: z.string().trim().min(1).max(64) });
export const interactionSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(240),
    fields: z.tuple([
      z.strictObject({
        type: z.literal("textarea"),
        name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
        value: z.string().trim().min(1).max(4096),
      }),
    ]),
    accept: action,
    dismiss: action,
  })
  .refine(
    (input) => input.accept.label !== input.dismiss.label,
    "Use distinct action labels",
  );

export type InteractionRequest = z.input<typeof interactionSchema>;
export type InteractionResult =
  | { accepted: true; values: Record<string, string> }
  | { accepted: false };

/** One editable decision per foreground Bash invocation. The parent owns
 * the conversation, deadline and prompt. No daemon module runs in the child. */
export async function requestInteraction(
  request: InteractionRequest,
): Promise<InteractionResult> {
  const input = interactionSchema.parse(request);
  const dir = process.env.CADET_INTERACTION_DIR;
  const deadline = Number(process.env.CADET_INTERACTION_DEADLINE);
  if (!dir || !Number.isFinite(deadline)) {
    throw new Error(
      "requestInteraction requires an interactive Guardian Bash turn",
    );
  }
  // Exclusive claim prevents two children from receiving each other's reply.
  const staging = join(dir, "writing");
  writeFileSync(join(dir, "claimed"), "", { flag: "wx", mode: 0o600 });
  writeFileSync(staging, JSON.stringify(input), { flag: "wx", mode: 0o600 });
  renameSync(staging, join(dir, "request.json"));
  const response = join(dir, "response.json");
  while (Date.now() < deadline && existsSync(dir)) {
    if (existsSync(response)) {
      const result = z
        .discriminatedUnion("accepted", [
          z.object({ accepted: z.literal(false) }),
          z.object({
            accepted: z.literal(true),
            text: z.string().trim().min(1).max(4096),
          }),
        ])
        .parse(JSON.parse(readFileSync(response, "utf8")));
      if (!result.accepted) {
        return { accepted: false };
      }
      return {
        accepted: true,
        values: { [input.fields[0].name]: result.text },
      };
    }
    await delay(100);
  }
  return { accepted: false };
}
