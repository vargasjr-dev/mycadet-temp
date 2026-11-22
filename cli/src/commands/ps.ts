import { getGatewayUrl } from "@mycadet/local-mode/contract";
import { getAppServerPaths } from "../lib/servers/common.js";
import { join } from "path";

import { DEFAULT_TUNNEL_PROVIDER, isTunnelProvider } from "../lib/tunnel.js";
import { loadNgrokDomain } from "../lib/tunnels/ngrok.js";
import {
  checkHealth,
  cliCommand,
  dockerResourceNames,
  execOutput,
  fetchGatewayPs,
  findAssistant,
  getActiveAssistant,
  getAssistantDisplayName,
  getGatewayPidPath,
  isProcessAlive,
  loadAllAssistants,
  loadGuardianToken,
  probeGatewayReadiness,
  readCloudToken,
  resolveEnvironmentName,
  resolveLogDir,
  type GatewayHealth,
  type ManagedProcessEntry,
} from "@mycadet/local-mode";

import { type LockfileAssistant } from "@mycadet/local-mode/contract";
import { readRootProcesses } from "../lib/assistant-config";
import { parseAssistantTargetArg } from "../lib/assistant-target-args.js";

import { withStatusEmoji } from "../lib/status-emoji";
import {
  syncCloudAssistants,
  type SyncLogger,
} from "../lib/sync-cloud-assistants";

// ── Table formatting helpers ────────────────────────────────────

/**
 * What each row's `type` column says: the KIND of process the row describes.
 * Assistant's emoji is a single code point (🤖, same class as 🚇/🌐) on
 * purpose: ZWJ sequences compose into one glyph in Terminal.app but render
 * as TWO glyphs in VSCode's xterm.js — eating an extra 2 cells and shoving
 * every later column out of alignment (the 🧑‍🚀 incident).
 */
const ASSISTANT_TYPE = "🤖 Assistant";
const TUNNEL_TYPE = "🚇 Tunnel";
const APP_TYPE = "🌐 App";

interface TableRow {
  name: string;
  type: string;
  status: string;
  info: string;
}

interface ColWidths {
  name: number;
  type: number;
  status: number;
  info: number;
}

/**
 * Terminal display width for table alignment: emoji render two cells wide
 * (including ZWJ sequences like 🧑‍🚀 and VS16 pairs like ⚠️), while the ZWJ
 * and variation selectors themselves render zero. `.length` counts UTF-16
 * units and none of that, which is what broke the STATUS and INFO columns
 * whenever an emoji appeared in an earlier one.
 */
export function displayWidth(s: string): number {
  const chars = [...s];
  let width = 0;
  // A ZWJ joins the previous and next glyphs into ONE grapheme (🧑‍🚀 renders
  // as a single 2-cell astronaut), so the glyph after a ZWJ adds no width.
  let joinedByZwj = false;
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]?.codePointAt(0) ?? 0;
    // Zero-width: the joiner, the variation selectors, skin-tone modifiers.
    if (cp === 0x200d) {
      joinedByZwj = true;
      continue;
    }
    if (cp === 0xfe0e || cp === 0xfe0f) continue;
    if (cp >= 0x1f3fb && cp <= 0x1f3ff) continue;
    const next = chars[i + 1]?.codePointAt(0);
    if (!joinedByZwj) {
      // A VS16 after a narrow symbol forces emoji presentation — two cells.
      width += isWideCodePoint(cp) || next === 0xfe0f ? 2 : 1;
    }
    joinedByZwj = false;
  }
  return width;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals and punctuation
    (cp >= 0x3040 && cp <= 0x318f) || // Hiragana, Katakana, bopomofo
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compatibility forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000 // emoji and symbol blocks (🟢, 🚀, 🧑, …)
  );
}

function pad(s: string, w: number): string {
  return s + " ".repeat(Math.max(0, w - displayWidth(s)));
}

function computeColWidths(
  rows: TableRow[],
  headers: TableRow = {
    name: "NAME",
    type: "TYPE",
    status: "STATUS",
    info: "INFO",
  },
): ColWidths {
  const all = [headers, ...rows];
  return {
    name: Math.max(...all.map((r) => displayWidth(r.name))),
    type: Math.max(...all.map((r) => displayWidth(r.type))),
    status: Math.max(
      ...all.map((r) => displayWidth(r.status)),
      "checking...".length,
    ),
    info: Math.max(...all.map((r) => displayWidth(r.info))),
  };
}

export function formatRow(r: TableRow, colWidths: ColWidths): string {
  return `  ${pad(r.name, colWidths.name)}  ${pad(r.type, colWidths.type)}  ${pad(r.status, colWidths.status)}  ${r.info}`;
}

function printTable(
  rows: TableRow[],
  headers: TableRow = {
    name: "PROCESS",
    type: "TYPE",
    status: "STATUS",
    info: "INFO",
  },
): void {
  const colWidths = computeColWidths(rows, headers);
  console.log(formatRow(headers, colWidths));
  const sep = `  ${"-".repeat(colWidths.name)}  ${"-".repeat(colWidths.type)}  ${"-".repeat(colWidths.status)}  ${"-".repeat(colWidths.info)}`;
  console.log(sep);
  for (const row of rows) {
    console.log(formatRow(row, colWidths));
  }
}

// ── Focused assistant view (two columns) ────────────────────────

function printFocusedTable(rows: FocusedRow[]): void {
  const nameWidth = Math.max(
    ...rows.map((r) => displayWidth(r.name)),
    "PROCESS".length,
  );
  const infoWidth = Math.max(
    ...rows.map((r) => displayWidth(r.info)),
    "INFO".length,
  );
  console.log(`  ${pad("PROCESS", nameWidth)}  ${pad("INFO", infoWidth)}`);
  console.log(`  ${"-".repeat(nameWidth)}  ${"-".repeat(infoWidth)}`);
  for (const row of rows) {
    console.log(`  ${pad(row.name, nameWidth)}  ${row.info}`);
  }
}

// ── Managed process tree rendering ──────────────────────────────

const STATUS_LABELS: Record<ManagedProcessEntry["status"], string> = {
  running: "running",
  not_running: "not running",
  unreachable: "unreachable",
};

/**
 * One row of the focused assistant view: NAME and INFO only. The focused
 * table has no TYPE or STATUS columns — every tree row is a live process by
 * definition, and state that matters (CES session, unreachable gateway)
 * reads as INFO.
 */
interface FocusedRow {
  name: string;
  info: string;
}

function flattenProcessTree(
  entries: ManagedProcessEntry[],
  depth = 0,
): FocusedRow[] {
  const rows: FocusedRow[] = [];
  for (const entry of entries) {
    const children = entry.children ?? [];

    rows.push({
      name:
        depth === 0 ? entry.name : `${"  ".repeat(depth - 1)}├─ ${entry.name}`,
      info:
        entry.status === "running"
          ? (entry.info ?? "")
          : [entry.info, STATUS_LABELS[entry.status]]
              .filter(Boolean)
              .join(" | "),
    });

    for (let j = 0; j < children.length; j++) {
      const child = children[j];
      const isLast = j === children.length - 1;
      const prefix = `${"  ".repeat(depth)}${isLast ? "└─" : "├─"} ${child.name}`;
      rows.push({
        name: prefix,
        info:
          child.status === "running"
            ? (child.info ?? "")
            : [child.info, STATUS_LABELS[child.status]]
                .filter(Boolean)
                .join(" | "),
      });

      // Recurse into grandchildren
      const grandchildren = child.children ?? [];
      if (grandchildren.length > 0) {
        rows.push(...flattenProcessTree(grandchildren, depth + 2));
      }
    }
  }
  return rows;
}

// ── Remote process listing via SSH ──────────────────────────────

function isLocalProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function locationFor(entry: LockfileAssistant): string {
  if (entry.cloud === "local") {
    return entry.instanceDir ?? "unknown — no instance dir recorded";
  }
  if (entry.cloud === "docker") {
    return `docker container ${dockerResourceNames(entry.assistantId).assistantContainer}`;
  }
  return getGatewayUrl(entry);
}

async function getAssistantProcessRows(
  entry: LockfileAssistant,
): Promise<FocusedRow[]> {
  console.log(
    `Processes for ${getAssistantDisplayName(entry)} — ${entry.cloud}:`,
  );
  console.log(`Location: ${locationFor(entry)}\n`);

  // One path for every remote: the gateway's own process-tree API. The
  // gateway serves it regardless of topology — local and docker publish it
  // on their loopback port, remotes at their recorded address — so ps never
  // discriminated by remote in the first place. The tree carries the
  // assistant's descendants plus the gateway and the credential executor.
  const gatewayUrl = getGatewayUrl(entry);
  const token = loadGuardianToken(entry.assistantId)?.accessToken;
  const result = await fetchGatewayPs(gatewayUrl, token);
  if (!result.ok) {
    return [
      {
        name: "assistant",
        info: `unreachable — ${result.reason}`,
      },
    ];
  }
  return result.ok && result.processes.length > 0
    ? flattenProcessTree(result.processes)
    : [
        {
          name: "assistant",
          info: "unreachable — the gateway reported an empty process tree; is the assistant running?",
        },
      ];
}

/** A CLI-managed process row, plus the assistant it fronts (when recorded). */
interface RootManagedRow {
  row: TableRow;
  assistantId?: string;
}

async function getRootManagedRows(): Promise<RootManagedRow[]> {
  const { tunnel, app } = readRootProcesses();
  const rows: RootManagedRow[] = [];

  if (tunnel) {
    const alive = isLocalProcessAlive(tunnel.pid);
    const info = [tunnel.publicUrl, `PID ${tunnel.pid}`]
      .filter(Boolean)
      .join(" | ");
    rows.push({
      row: {
        name: tunnel.provider ?? "unknown provider",
        type: TUNNEL_TYPE,
        status: withStatusEmoji(alive ? "running" : "not running"),
        info: alive ? info : `${info} (exited)`,
      },
    });
  }
  if (app?.pid !== undefined) {
    const alive = isLocalProcessAlive(app.pid);
    const listenUrl = `http://127.0.0.1:${app.port}`;
    const info = [listenUrl, `PID ${app.pid}`].join(" | ");
    rows.push({
      row: {
        name: "bun",
        type: APP_TYPE,
        status: withStatusEmoji(alive ? "running" : "not running"),
        info: alive ? info : `${info} (exited)`,
      },
    });
  }
  return rows;
}

// ── Root-managed process detail views ───────────────────────────

function detailLine(label: string, value: string | null | undefined): void {
  console.log(`  ${label.padEnd(17)}${value ?? "—"}`);
}

/**
 * Full info for one CLI-managed process: `cadet ps app` / `cadet app status`
 * (the app server) and `cadet ps ngrok` / `cadet tunnel status` (the tunnel
 * agent — any provider name, or "tunnel"). These names resolve before
 * assistant lookup: a built-in process name wins. Returns false when the
 * identifier names neither, so the caller falls through to the assistant
 * lookup.
 */
export async function printRootProcessDetail(
  identifier: string,
): Promise<boolean> {
  const name = identifier.toLowerCase();
  const { tunnel, app } = readRootProcesses();

  // "bun" is the ps row's name (the server is a Bun process); "app" is the
  // `cadet app status` spelling of the same detail view.
  if (name === "app" || name === "bun") {
    console.log("App server:");
    if (!app?.pid) {
      // No record at all — distinct from a record whose process died
      // ("not running"): this machine has never started the app server.
      console.log(`  not recorded — start it with \`cadet app start\``);
      return true;
    }
    const alive = isLocalProcessAlive(app.pid);
    // The app server's state is machine-level (XDG), so it reads the same record
    // no matter which assistant the root lockfile names.
    detailLine("Status:", alive ? "running" : "not running");
    detailLine("PID:", String(app.pid));
    detailLine("Listen:", `http://127.0.0.1:${app.port}`);
    detailLine("Started:", app.startedAt);
    detailLine("Log:", getAppServerPaths().logPath);
    return true;
  }

  const provider: string | null = tunnel?.provider ?? null;
  if (name === "tunnel" || isTunnelProvider(name)) {
    console.log(
      name === "tunnel" ? "Tunnel agent:" : `Tunnel agent (${name}):`,
    );
    if (!tunnel) {
      // No record at all — distinct from a record whose process died
      // ("not running"): this machine has never started a tunnel. Mirrors
      // the app server branch's distinction above.
      console.log(`  not recorded — start it with \`cadet tunnel start\``);
      return true;
    }
    if (name !== "tunnel" && (provider ?? DEFAULT_TUNNEL_PROVIDER) !== name) {
      console.log(
        `  no ${name} tunnel is recorded — the recorded tunnel's provider is ${provider ?? "unknown"}.`,
      );
      return true;
    }
    const alive = isLocalProcessAlive(tunnel.pid);
    detailLine("Status:", alive ? "running" : "not running");
    detailLine("PID:", String(tunnel.pid));
    detailLine("Provider:", provider ?? DEFAULT_TUNNEL_PROVIDER);
    detailLine("URL:", tunnel.publicUrl);
    if ((provider ?? DEFAULT_TUNNEL_PROVIDER) === "ngrok") {
      detailLine("Reserved domain:", loadNgrokDomain());
    }
    detailLine("Started:", tunnel.startedAt);
    detailLine("Log:", join(resolveLogDir(), "tunnel.log"));
    return true;
  }

  return false;
}

/**
 * Fold the CLI-managed process rows into ONE table with the assistant rows.
 * Tunnel agents and the app server are root resources of the machine, not
 * children of whichever assistant they front — especially as the web bundle
 * splits into /app and /ui — so every CLI-managed row renders machine-level.
 */
async function assistantRowsWithRootProcesses(
  assistants: LockfileAssistant[],
  healths: GatewayHealth[],
  activeId: string | null,
): Promise<TableRow[]> {
  const rootRows = (await getRootManagedRows()).map((managed) => managed.row);

  const rows: TableRow[] = [];
  assistants.forEach((entry, i) => {
    rows.push(formatAssistantListRow(entry, activeId, healths[i]!));
  });
  rows.push(...rootRows);
  return rows;
}

// ── List all assistants (no arg) ────────────────────────────────

function formatAssistantListRow(
  entry: LockfileAssistant,
  activeId: string | null,
  health: GatewayHealth,
): TableRow {
  const infoParts: string[] = [];
  infoParts.push(getGatewayUrl(entry));
  if (entry.cloud) infoParts.push(`remote: ${entry.cloud}`);

  const prefix = entry.assistantId === activeId ? "* " : "  ";
  return {
    name: prefix + getAssistantDisplayName(entry),
    type: ASSISTANT_TYPE,
    status: withStatusEmoji(health.status),
    info: infoParts.join(" | "),
  };
}

/** A local assistant whose gateway process is gone is asleep, not down —
 * and likewise a docker assistant whose container isn't running, answered
 * from `docker inspect` without dialing a dead port. If the gateway does
 * answer, the assistant behind it can still be dead, so ask `/readyz`. */
async function assistantListHealth(
  entry: LockfileAssistant,
): Promise<GatewayHealth> {
  if (
    entry.cloud === "local" &&
    !isProcessAlive(getGatewayPidPath(entry)).alive
  ) {
    return { status: "sleeping", authenticated: true };
  }
  if (entry.cloud === "docker") {
    const state = await getDockerContainerState(
      dockerResourceNames(entry.assistantId).assistantContainer,
    );
    if (state !== "running") {
      return { status: "sleeping", authenticated: true };
    }
  }
  const health = await checkHealth(entry);
  if (
    (entry.cloud === "local" || entry.cloud === "docker") &&
    health.version !== undefined &&
    (await probeGatewayReadiness(getGatewayUrl(entry))) === "unreachable"
  ) {
    return { ...health, status: "assistant down" };
  }
  return health;
}

/** The container's `State.Status`, or null when docker can't answer. */
async function getDockerContainerState(
  containerName: string,
): Promise<string | null> {
  try {
    const output = await execOutput(
      "docker",
      ["container", "inspect", "--format", "{{.State.Status}}", containerName],
      { timeoutMs: 5_000 },
    );
    return output.trim() || null;
  } catch {
    return null;
  }
}

export async function listAllAssistants(verbose: boolean): Promise<void> {
  const envName = resolveEnvironmentName();
  // Production is what everyone gets by default — saying so is noise. Only
  // surface the line when the environment differs from the default.
  if (envName !== "production") {
    console.log(`Environment: ${envName}`);
  }

  const log: SyncLogger | undefined = verbose
    ? (msg) => console.log(`  [verbose] ${msg}`)
    : undefined;

  // Sync cloud assistants (when logged in) before listing. Login status has
  // its own command — `cadet whoami` — so ps stays silent about it.
  const cloudToken = readCloudToken();
  if (!cloudToken) {
    log?.("No platform token found — skipping cloud sync");
  } else {
    // A failed sync (offline, expired token) just means cloud-managed
    // assistants may be stale — the local list still renders.
    await syncCloudAssistants(cloudToken, { log });
  }
  console.log("");

  const assistants = loadAllAssistants();
  const activeId = getActiveAssistant();

  if (assistants.length === 0) {
    // No assistants, but the CLI may still manage root processes (the app
    // server, the tunnel) — they deserve table rows too, same as the
    // assistants-present path renders them.
    const rootRows = (await getRootManagedRows()).map((managed) => managed.row);
    if (rootRows.length === 0) {
      console.log("No assistants found.");
      return;
    }
    printTable(rootRows, {
      name: "NAME",
      type: "TYPE",
      status: "STATUS",
      info: "INFO",
    });
    console.log("");
    return;
  }

  const healths = await Promise.all(assistants.map(assistantListHealth));

  printTable(
    await assistantRowsWithRootProcesses(assistants, healths, activeId),
    { name: "NAME", type: "TYPE", status: "STATUS", info: "INFO" },
  );
  console.log("");
}

// ── Entry point ─────────────────────────────────────────────────

export const ps = Object.assign(
  async function ps(): Promise<void> {
    const args = process.argv.slice(3);
    if (args.includes("--help") || args.includes("-h")) {
      console.log(`Usage: ${cliCommand()} ps [<name-or-id>] [--verbose]`);
      console.log("");
      console.log(
        "List all assistants, or show processes for a specific assistant.",
      );
      console.log("");
      console.log("Arguments:");
      console.log(
        "  <name-or-id> Show processes for the assistant display name or ID.",
        "               Built-in names show the CLI-managed processes instead:",
        "               `app` (the app server), `ngrok`/`tunnel` (the agent)",
      );
      console.log("");
      console.log("Options:");
      console.log(
        "  --verbose    Show diagnostic logs (platform sync, auth issues)",
      );
      process.exit(0);
    }

    const verbose = args.includes("--verbose");
    const assistantIdentifier = parseAssistantTargetArg(args);

    if (!assistantIdentifier) {
      await listAllAssistants(verbose);
      return;
    }

    // Built-in process names (`app`, `ngrok`, any provider, `tunnel`)
    // detail the CLI-managed processes before assistant lookup — they can
    // never collide with an assistant name worth shadowing.
    if (await printRootProcessDetail(assistantIdentifier)) return;

    const entry = findAssistant(assistantIdentifier);
    if (!entry) {
      console.error(
        `No assistant found with name or ID '${assistantIdentifier}'.`,
      );
      process.exit(1);
    }

    const rows = await getAssistantProcessRows(entry);
    printFocusedTable(rows);
  },
  { description: "List assistants" },
);
