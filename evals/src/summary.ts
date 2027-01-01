import { join } from "node:path";
import { formatConversation, formatGrade } from "./report.js";

interface TrialRecord {
  scenario: { id: string; prompt: string };
  profile: { model: string };
  status: "completed" | "invalid";
  reply?: string;
  grade?: Parameters<typeof formatGrade>[1];
  failedStage?: string;
  error?: string;
}

export function formatSummary(record: TrialRecord) {
  const { scenario, profile, grade, reply, status } = record;
  const score =
    status === "invalid"
      ? "Invalid"
      : grade
        ? `${grade.score}/100`
        : "Ungraded";
  const body =
    status === "invalid"
      ? [record.failedStage, record.error].filter(Boolean).join("\n")
      : formatConversation(scenario.prompt, reply ?? "") +
        "\n" +
        formatGrade(scenario.id, grade);
  // Indent every line so model output cannot introduce Markdown or HTML.
  const block = body.trim().replace(/\r\n?/g, "\n").replace(/^/gm, "    ");
  return `## ${scenario.id} · ${score}\n\n${profile.model}\n\n${block}\n`;
}

if (import.meta.main) {
  const paths = Array.from(
    new Bun.Glob("runs/*/*.json").scanSync({
      cwd: join(import.meta.dir, ".."),
      absolute: true,
    }),
  ).sort();
  if (!paths.length)
    console.log("No trial records were written. Check the run logs.");
  for (const path of paths)
    console.log(formatSummary(await Bun.file(path).json()));
}
