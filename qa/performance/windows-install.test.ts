import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { promisify } from "node:util";

const run = promisify(execFile);

const SAMPLES = 3;
const BOOT_BUDGET_MS = 120_000;

const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const INSTALL_DIR = join(process.env.LOCALAPPDATA ?? "", "Programs", "Cadet Dev");
const EXE = join(INSTALL_DIR, "Cadet Dev.exe");
const UNINSTALLER = join(INSTALL_DIR, "Uninstall Cadet Dev.exe");
const LOG_PATH = join(process.env.APPDATA ?? "", "@mycadet", "windows", "logs", "cadet.log");
const ARTIFACT_DIR = join(workspace, "installer");
const RESULTS_PATH = join(workspace, "windows-install-perf-results.json");

type Row = { metric: string; value: string };
const rows: Row[] = [];
const results: Record<string, unknown> = {};

const seconds = (ms: number) => Math.round(ms / 100) / 10;

async function findInstaller(): Promise<string> {
  const candidates = readdirSync(ARTIFACT_DIR).filter((name) => name.endsWith(".exe"));
  expect(candidates.length, `expected one installer exe in ${ARTIFACT_DIR}`).toBe(1);
  return join(ARTIFACT_DIR, candidates[0]);
}

function fileCount(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
    if (!entry.isDirectory()) return total + 1;
    return total + fileCount(join(dir, entry.name));
  }, 0);
}

async function silentInstall(): Promise<number> {
  const installer = await findInstaller();
  const started = Date.now();
  await run(installer, ["/S"]);
  const elapsed = seconds(Date.now() - started);
  expect(existsSync(INSTALL_DIR), `/S install produced no directory at ${INSTALL_DIR}`).toBe(true);
  const files = fileCount(INSTALL_DIR);
  expect(files, `install looks truncated (${files} files)`).toBeGreaterThan(100);
  return elapsed;
}

async function uninstall() {
  if (existsSync(UNINSTALLER)) await run(UNINSTALLER, ["/S"]);
  rmSync(INSTALL_DIR, { recursive: true, force: true });
}

async function setDefender(realtime: boolean) {
  const value = realtime ? "$true" : "$false";
  await run("powershell", ["-NoProfile", "-Command", `Set-MpPreference -DisableRealtimeMonitoring ${value}`]);
  const state = await run("powershell", ["-NoProfile", "-Command", "(Get-MpPreference).DisableRealtimeMonitoring"]);
  const disabled = state.stdout.trim() === "True";
  if (disabled === realtime) {
    throw new Error(`could not ${realtime ? "enable" : "disable"} Defender real-time monitoring; the phase would measure the wrong thing`);
  }
}

// The shell writes [app] ready to its log when the main process finishes
// booting. A DNF here is a signal, not a test failure — a timeout would
// have caught the white-screen boot, and the number speaks for itself.
async function bootToReady(): Promise<number | "dnf"> {
  rmSync(LOG_PATH, { force: true });
  const started = Date.now();
  const child = Bun.spawn([EXE], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  try {
    while (Date.now() - started < BOOT_BUDGET_MS) {
      await Bun.sleep(1_000);
      if (!existsSync(LOG_PATH)) continue;
      if (readFileSync(LOG_PATH, "utf8").includes("[app] ready")) return seconds(Date.now() - started);
    }
    return "dnf";
  } finally {
    await run("taskkill", ["/IM", "Cadet Dev.exe", "/F"]).catch(() => {});
  }
}

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function record(metric: string, value: string, key: string, data: unknown) {
  rows.push({ metric, value });
  results[key] = data;
}

describe.skipIf(process.platform !== "win32")("windows install performance", () => {
  test(
    "silent install, Defender on",
    async () => {
      const samples: number[] = [];
      for (let i = 0; i < SAMPLES; i += 1) {
        samples.push(await silentInstall());
        await uninstall();
      }
      record(`silent install, median of ${SAMPLES} (Defender on)`, `${median(samples)}s`, "install_seconds_defender_on", samples);
    },
    30 * 60 * 1000,
  );

  test(
    "silent install, Defender off",
    async () => {
      await setDefender(false);
      try {
        const samples: number[] = [];
        for (let i = 0; i < SAMPLES; i += 1) {
          samples.push(await silentInstall());
          await uninstall();
        }
        record(`silent install, median of ${SAMPLES} (Defender off)`, `${median(samples)}s`, "install_seconds_defender_off", samples);
      } finally {
        await setDefender(true);
      }
    },
    30 * 60 * 1000,
  );

  test(
    "first boot to [app] ready",
    async () => {
      await silentInstall();
      const elapsed = await bootToReady();
      record("first boot to [app] ready", `${elapsed}s`, "boot_to_ready_seconds", elapsed);
    },
    20 * 60 * 1000,
  );

  afterAll(() => {
    const payload = { ...results, summary_rows: rows };
    writeFileSync(RESULTS_PATH, JSON.stringify(payload, null, 2));
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (!summaryPath) return;
    const lines = ["## Windows install performance", "", "| metric | value |", "| --- | --- |"];
    for (const row of rows) lines.push(`| ${row.metric} | ${row.value} |`);
    appendFileSync(summaryPath, `${lines.join("\n")}\n`);
  });
});
