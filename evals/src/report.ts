import { stripVTControlCharacters } from "node:util";
import type { gradeReply } from "./grading.js";

export function formatGrade(
  id: string,
  grade: Awaited<ReturnType<typeof gradeReply>> | undefined,
) {
  if (!grade) return `${id}  ungraded`;
  const lines = [`${id}  ${grade.score}/100`];
  for (const check of grade.checks) {
    const detail =
      check.check === "decision"
        ? ` (P(yes) = ${check.probability.toFixed(3)})`
        : check.check === "maxWords"
          ? ` ${grade.wordCount}/${check.limit} words`
          : "";
    lines.push(
      `  ${check.passed ? "PASS" : "FAIL"}  ${check.description}${detail} (${check.points} pts)`,
    );
  }
  return lines.join("\n");
}

export function formatConversation(prompt: string, reply: string) {
  const indent = (text: string) =>
    stripVTControlCharacters(text).replace(/\r/g, "").replace(/^/gm, "  ");
  return `\nGuardian\n${indent(prompt)}\n\nCadet\n${indent(reply)}\n`;
}
