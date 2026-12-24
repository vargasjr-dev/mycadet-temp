import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Lesson = {
  id: string;
  createdAt: string;
  conversationId: string;
  messageId: string;
  feedback: { type: "tell"; text: string };
};

const lessonsDir = join(import.meta.dir, "..", "data", "lessons");

export function saveLesson(lesson: Lesson) {
  // Publish only a complete file. A retry cannot replace the first acceptance.
  mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
  const temp = join(lessonsDir, `.${crypto.randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(lesson) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  try {
    linkSync(temp, join(lessonsDir, `${lesson.id}.json`));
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
