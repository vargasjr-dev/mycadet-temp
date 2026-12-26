import type { gradeReply } from "./grading.js";

export function formatGrade(
  id: string,
  grade: ReturnType<typeof gradeReply> | undefined,
) {
  if (!grade) return `${id}  ungraded`;
  const lines = [`${id}  ${grade.score}/100`];
  for (const check of grade.checks) {
    const weight = `${check.points} pts${check.required ? ", required" : ""}`;
    const words =
      check.check === "maxWords"
        ? ` ${grade.wordCount}/${check.limit} words`
        : "";
    lines.push(
      `  ${check.passed ? "PASS" : "FAIL"}  ${check.description}${words} (${weight})`,
    );
  }
  if (grade.checks.some((check) => check.required && !check.passed))
    lines.push("A required check failed, so the score is zero.");
  return lines.join("\n");
}
