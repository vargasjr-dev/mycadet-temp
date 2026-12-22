import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { InteractionResponseContext } from "@mycadet/plugin-api";

export type Lesson = {
  id: string;
  createdAt: string;
  conversationId: string;
  messageId: string;
  feedback: { type: "tell"; text: string };
};

const lessonsDir = join(import.meta.dir, "data", "lessons");
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function saveLesson(response: InteractionResponseContext) {
  const { requestId, messageId, conversationId } = response;
  const text =
    response.accepted === true ? response.values?.feedback : undefined;
  if (
    typeof requestId !== "string" ||
    !uuid.test(requestId) ||
    typeof messageId !== "string" ||
    !uuid.test(messageId) ||
    typeof conversationId !== "string" ||
    !conversationId.trim() ||
    conversationId !== process.env.__CONVERSATION_ID ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 4096
  ) {
    throw new Error("Invalid lesson acceptance");
  }
  const lesson: Lesson = {
    id: requestId,
    createdAt: new Date().toISOString(),
    conversationId,
    messageId,
    feedback: { type: "tell", text },
  };

  // Publish only a complete file. A retry cannot replace the first acceptance.
  mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
  const temp = join(lessonsDir, `.${crypto.randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(lesson) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  try {
    linkSync(temp, join(lessonsDir, `${requestId}.json`));
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "EEXIST")
    ) {
      throw error;
    }
  } finally {
    unlinkSync(temp);
  }
}
