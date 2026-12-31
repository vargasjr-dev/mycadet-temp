import { AsyncLocalStorage } from "node:async_hooks";
import { stripVTControlCharacters } from "node:util";

interface TrialContext {
  cleanup: AsyncDisposableStack;
  stage?: string;
  started: number;
  guest: boolean;
  timer?: ReturnType<typeof setInterval>;
}

const trials = new AsyncLocalStorage<TrialContext>();

export async function withTrial<T>(
  run: () => Promise<T>,
  { guest = false } = {},
) {
  const trial: TrialContext = {
    cleanup: new AsyncDisposableStack(),
    started: performance.now(),
    guest,
  };
  // Guest stdout carries a single JSON record back to the host.
  if (!guest) trial.timer = setInterval(() => logStage(trial, "…"), 15_000);
  let success = false;
  try {
    const result = await trials.run(trial, run);
    success = true;
    return result;
  } finally {
    clearInterval(trial.timer);
    logStage(trial, success ? "✓" : "✗");
  }
}

function logStage(trial: TrialContext, mark: string) {
  if (trial.guest || !trial.stage) return;
  const elapsed = (performance.now() - trial.started) / 1000;

  console.log(`  ${mark} ${trial.stage} (${elapsed.toFixed(1)}s)`);
}

function context() {
  const trial = trials.getStore();
  if (!trial) throw new Error("Missing active trial");
  return trial;
}

export function progress(stage: string) {
  const trial = context();
  logStage(trial, "✓");
  trial.stage = stage;
  trial.started = performance.now();
  trial.timer?.refresh();
  if (!trial.guest) console.log(`  → ${stage}`);
}

export function currentStage() {
  return context().stage;
}

export function trialCleanup() {
  return context().cleanup;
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
