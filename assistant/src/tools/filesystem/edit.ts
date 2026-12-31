import { z } from "zod";

import { throwIfCancelled } from "../../plugin-api/tool-cancellation.js";
import { FileSystemOps } from "../shared/filesystem/file-ops-service.js";
import { formatEditDiff } from "../shared/filesystem/format-diff.js";
import { sandboxPolicyWithHostFallback } from "../shared/filesystem/path-policy.js";
import {
  invalidToolInputResult,
  toToolInputSchema,
} from "../shared/zod-tool-schema.js";
import { RiskLevel } from "../tool-types.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolExecutionResult,
} from "../types.js";

/** Most edits one call may carry. */
const MAX_EDITS = 50;

const replaceAllSchema = z
  .boolean()
  .describe(
    "Replace all occurrences of old_string instead of requiring a unique match (default: false)",
  )
  .optional()
  .catch(undefined);

/**
 * Model-input schema, the single source for both runtime validation (via
 * `TOOL_INPUT_SCHEMAS`) and the advertised `input_schema` below. `replace_all`
 * catches to `undefined` because the tool has always treated anything but a
 * literal `true` as "single match" — a malformed value degrades the same way
 * instead of failing the call.
 *
 * A call carries either one edit (`old_string` / `new_string`) or a list in
 * `edits`; {@link resolveFileEdits} enforces that it is exactly one of them.
 */
export const fileEditInputSchema = z.looseObject({
  path: z
    .string()
    .min(1)
    .describe(
      "The path to the file to edit (absolute or relative to working directory)",
    ),
  old_string: z
    .string()
    .min(1, { message: "old_string must not be empty" })
    .describe("The exact text to find in the file")
    .optional(),
  new_string: z.string().describe("The replacement text").optional(),
  replace_all: replaceAllSchema,
  edits: z
    .array(
      z.object({
        old_string: z
          .string()
          .min(1, { message: "old_string must not be empty" })
          .describe("The exact text to find"),
        new_string: z.string().describe("The replacement text"),
        replace_all: replaceAllSchema,
      }),
    )
    .min(1)
    .max(MAX_EDITS)
    .describe(
      `Several edits to the same file, made in one write (at most ${MAX_EDITS}). Each applies to the result of the one before. If any of them does not match, none is made. Use instead of old_string / new_string.`,
    )
    .optional(),
  activity: z
    .string()
    .describe(
      "Brief non-technical explanation of what you are doing and why, shown as a status update.",
    )
    .optional()
    .catch(undefined),
});

type FileEditInput = z.infer<typeof fileEditInputSchema>;

export interface FileEdit {
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

/**
 * The edits a call asks for, or why it asks for none: it must carry either
 * `old_string` and `new_string` or a list in `edits`, and no edit may leave
 * its text unchanged.
 */
export function resolveFileEdits(
  input: FileEditInput,
): { ok: true; edits: FileEdit[] } | { ok: false; error: string } {
  const single =
    input.old_string !== undefined || input.new_string !== undefined;
  if (input.edits && single) {
    return {
      ok: false,
      error: "Pass either old_string and new_string, or edits, not both",
    };
  }
  const edits: FileEdit[] = input.edits
    ? input.edits.map((edit) => ({
        oldString: edit.old_string,
        newString: edit.new_string,
        replaceAll: edit.replace_all === true,
      }))
    : input.old_string !== undefined && input.new_string !== undefined
      ? [
          {
            oldString: input.old_string,
            newString: input.new_string,
            replaceAll: input.replace_all === true,
          },
        ]
      : [];
  if (edits.length === 0) {
    return {
      ok: false,
      error: "Pass old_string and new_string, or a list of edits",
    };
  }
  const unchanged = edits.findIndex(
    (edit) => edit.oldString === edit.newString,
  );
  if (unchanged !== -1) {
    return {
      ok: false,
      error:
        edits.length === 1
          ? "old_string and new_string must be different"
          : `Edit ${unchanged + 1}: old_string and new_string must be different`,
    };
  }
  return { ok: true, edits };
}

export const fileEditTool = {
  name: "file_edit",
  description:
    "Replace an exact string in a file on your own machine with a new string. Use this for surgical edits instead of rewriting entire files. To change several places in one file, pass them together in `edits`: they are made in one write, or not at all if any does not match. Use host_file_edit for files on your guardian's device instead.",
  category: "filesystem",
  executionTarget: "sandbox",
  defaultRiskLevel: RiskLevel.Low,

  input_schema: toToolInputSchema(fileEditInputSchema, {
    advertiseRequired: ["activity"],
  }),

  async execute(
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolExecutionResult> {
    const parsed = fileEditInputSchema.safeParse(input);
    if (!parsed.success) {
      return invalidToolInputResult("file_edit", parsed.error);
    }
    const rawPath = parsed.data.path;
    const resolved = resolveFileEdits(parsed.data);
    if (!resolved.ok) {
      return { content: `Error: ${resolved.error}`, isError: true };
    }

    const ops = new FileSystemOps((path, opts) =>
      sandboxPolicyWithHostFallback(path, context.workingDir, opts),
    );

    throwIfCancelled(context);

    if (parsed.data.edits) {
      return editMany(ops, rawPath, resolved.edits, context);
    }
    const [{ oldString, newString, replaceAll }] = resolved.edits;

    const result = await ops.editFileSafe({
      path: rawPath,
      oldString,
      newString,
      replaceAll,
      ...(context.signal ? { signal: context.signal } : {}),
    });

    if (!result.ok) {
      const { error } = result;
      switch (error.code) {
        case "MATCH_NOT_FOUND":
          return {
            content: `Error: old_string not found in ${error.path}`,
            isError: true,
          };
        case "MATCH_AMBIGUOUS":
          return {
            content: `Error: old_string appears multiple times in ${error.path}. Provide more surrounding context to make it unique, or set replace_all to true.`,
            isError: true,
          };
        case "IO_ERROR":
          return {
            content: `Error editing file: ${error.message}`,
            isError: true,
          };
        default: {
          const hint =
            error.code === "PATH_OUT_OF_BOUNDS"
              ? ". To edit files outside the workspace, use the host_file_edit tool instead."
              : "";
          return { content: `Error: ${error.message}${hint}`, isError: true };
        }
      }
    }

    const {
      filePath,
      matchCount,
      oldContent,
      newContent,
      matchMethod,
      similarity,
      actualOld,
      actualNew,
    } = result.value;

    const diffText = formatEditDiff(actualOld, actualNew);

    if (replaceAll) {
      return {
        content: `Successfully replaced ${matchCount} occurrence${
          matchCount > 1 ? "s" : ""
        } in ${filePath}\n${diffText}`,
        isError: false,
        diff: { filePath, oldContent, newContent, isNewFile: false },
      };
    }

    const methodNote = describeMatchMethod(matchMethod, similarity);
    return {
      content: `Successfully edited ${filePath}${methodNote}\n${diffText}`,
      isError: false,
      diff: { filePath, oldContent, newContent, isNewFile: false },
    };
  },
} satisfies ToolDefinition;

function describeMatchMethod(
  matchMethod: "exact" | "whitespace" | "fuzzy",
  similarity: number,
): string {
  return matchMethod === "exact"
    ? ""
    : matchMethod === "whitespace"
      ? " (matched with whitespace normalization)"
      : ` (fuzzy matched, ${Math.round(similarity * 100)}% similar)`;
}

/** Several edits in one write; the file is untouched if any fails. */
async function editMany(
  ops: FileSystemOps,
  rawPath: string,
  edits: FileEdit[],
  context: ToolContext,
): Promise<ToolExecutionResult> {
  const result = await ops.editFileManySafe({
    path: rawPath,
    edits,
    ...(context.signal ? { signal: context.signal } : {}),
  });

  if (!result.ok) {
    const { error } = result;
    const hint =
      error.code === "MATCH_AMBIGUOUS"
        ? " Give that edit more surrounding context, or set its replace_all to true."
        : error.code === "PATH_OUT_OF_BOUNDS"
          ? ". To edit files outside the workspace, use the host_file_edit tool instead."
          : "";
    return { content: `Error: ${error.message}${hint}`, isError: true };
  }

  const { filePath, oldContent, newContent, applied } = result.value;
  const sections = applied.map((edit, index) => {
    const what =
      edit.matchCount > 1
        ? ` (${edit.matchCount} occurrences)`
        : describeMatchMethod(edit.matchMethod, edit.similarity);
    return `Edit ${index + 1}${what}:\n${formatEditDiff(edit.actualOld, edit.actualNew)}`;
  });
  return {
    content: `Successfully made ${applied.length} edits to ${filePath}\n${sections.join("\n")}`,
    isError: false,
    diff: { filePath, oldContent, newContent, isNewFile: false },
  };
}
