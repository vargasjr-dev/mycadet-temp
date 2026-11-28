import { z } from "zod";

import { contentBlockArraySchema } from "../providers/content-block-schema.js";
import type { ToolExecutionResult } from "../tools/types.js";

const hostToolResultSchema = z.object({
  content: z.string(),
  isError: z.boolean(),
  contentBlocks: contentBlockArraySchema.optional(),
});

/** Validate the internal payload before settling a pending host tool call. */
export function resolveHostToolResult(
  value: unknown,
  resolve: (result: ToolExecutionResult) => void,
): void {
  const result = hostToolResultSchema.safeParse(value);
  resolve(
    result.success
      ? result.data
      : { content: "Invalid result from the host tool", isError: true },
  );
}
