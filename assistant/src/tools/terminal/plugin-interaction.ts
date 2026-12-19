import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { interactionSchema } from "../../plugin-api/request-interaction.js";
import { getLogger } from "../../util/logger.js";
import type { ToolContext } from "../types.js";

/** A child may propose one decision. It cannot choose the conversation,
 * post a Guardian response or change the parent's permission policy. */
export function openPluginInteraction(
  context: ToolContext,
  env: Record<string, string>,
  timeoutMs: number,
): () => void {
  if (
    context.trustClass !== "guardian" ||
    !context.isInteractive ||
    !context.supportsDynamicUi ||
    context.signal?.aborted
  ) {
    return () => {};
  }
  const log = getLogger("plugin-interaction");
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "cadet-interaction-"));
  } catch {
    log.warn("Unable to prepare a plugin interaction directory");
    return () => {};
  }
  env.CADET_INTERACTION_DIR = dir;
  env.CADET_INTERACTION_DEADLINE = String(Date.now() + timeoutMs);
  const controller = new AbortController();
  const request = join(dir, "request.json");
  async function present() {
    const file = lstatSync(request);
    if (!file.isFile() || file.size > 32768) {
      throw new Error("Invalid interaction file");
    }
    const input = interactionSchema.parse(
      JSON.parse(readFileSync(request, "utf8")),
    );
    const { QuestionPrompter } =
      await import("../../permissions/question-prompter.js");
    const result = await new QuestionPrompter().prompt({
      conversationId: context.conversationId,
      toolUseId: context.toolUseId,
      signal: controller.signal,
      questions: [
        {
          question: input.title,
          initialValue: input.fields[0].value,
          options: [],
        },
        {
          question: input.title,
          options: [
            { id: "accept", label: input.accept.label },
            { id: "dismiss", label: input.dismiss.label },
          ],
        },
      ],
    });
    const [field, action] = result.entries;
    if (
      result.overall === "completed" &&
      !result.answeredInChat &&
      action?.decision === "option" &&
      action.optionId === "accept" &&
      field?.decision === "free_text" &&
      field.text?.trim() &&
      field.text.length <= 4096
    ) {
      return { accepted: true, text: field.text };
    }
    return { accepted: false };
  }

  // Poll only while a capable foreground shell is alive. Atomic renames
  // prevent either process observing a partially written JSON document.
  const timer = setInterval(() => {
    if (!existsSync(request)) {
      return;
    }
    clearInterval(timer);
    void present()
      .catch(() => {
        log.warn("Unable to present plugin interaction");
        return { accepted: false };
      })
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        const staging = join(dir, "reply");
        writeFileSync(staging, JSON.stringify(result), {
          flag: "wx",
          mode: 0o600,
        });
        renameSync(staging, join(dir, "response.json"));
      })
      .catch(() => log.warn("Unable to deliver plugin interaction response"));
  }, 150);
  function close() {
    if (controller.signal.aborted) {
      return;
    }
    clearInterval(timer);
    controller.abort();
    context.signal?.removeEventListener("abort", close);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      log.warn("Unable to clean up plugin interaction directory");
    }
  }
  context.signal?.addEventListener("abort", close, { once: true });
  return close;
}
