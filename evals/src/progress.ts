import { stripVTControlCharacters } from "node:util";

export type Progress = (stage: string) => void;

export function trialProgress(write = console.error) {
  let stage = "";
  let started = performance.now();
  const elapsed = () => ((performance.now() - started) / 1000).toFixed(1) + "s";
  const timer = setInterval(() => {
    if (stage) write(`  … ${stage} (${elapsed()})`);
  }, 15_000);
  return {
    start(next: string) {
      if (stage) write(`  ✓ ${stage} (${elapsed()})`);
      stage = next;
      started = performance.now();
      timer.refresh();
      write(`  → ${stage}`);
    },
    finish(success: boolean) {
      clearInterval(timer);
      if (stage) write(`  ${success ? "✓" : "✗"} ${stage} (${elapsed()})`);
    },
  };
}

// Keep subprocess diagnostics bounded and out of the guest's JSON stdout.
export function diagnostic(text: string) {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  const clean = stripVTControlCharacters(text);
  return (key ? clean.replaceAll(key, "[redacted]") : clean)
    .replace(
      /(bearer|token|password|api[_-]?key)([=: ]+)[^\s]+/gi,
      "$1$2[redacted]",
    )
    .trim()
    .slice(-2048);
}
