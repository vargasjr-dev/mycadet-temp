import { app, BrowserWindow, net, powerMonitor } from "electron";

import { getGatewayUrl, readLockfile } from "@mycadet/local-mode";
import { setBackendReachable } from "./status";

const PROBE_INTERVAL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

let probeTimer: ReturnType<typeof setInterval> | null = null;
let probing = false;

/**
 * The active assistant's gateway healthz URL, or undefined when there is
 * nothing on this machine to probe: no active entry, a platform-managed
 * entry (the cloud's health rides the platform's operational-status
 * polling, and baseten's edge is minted dynamically), or one whose gateway
 * address is not recorded. On-machine topologies probe loopback; a paired
 * remote (`cadet connect import`) probes its recorded https address.
 */
function activeGatewayHealthz(): string | undefined {
  const { assistants, activeAssistant } = readLockfile();
  const entry = assistants.find((a) => a.assistantId === activeAssistant);
  if (
    !entry ||
    (entry.cloud !== "local" &&
      entry.cloud !== "docker" &&
      entry.cloud !== "custom") ||
    !entry.port
  ) {
    return undefined;
  }
  return `${getGatewayUrl(entry)}/healthz`;
}

async function runProbeOnce(): Promise<void> {
  if (probing) {
    return;
  }
  probing = true;
  try {
    const url = activeGatewayHealthz();
    if (!url) {
      return;
    }
    const ok = await net
      .fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      .then((r) => r.ok)
      .catch(() => false);
    setBackendReachable(ok);
  } finally {
    probing = false;
  }
}

function hasVisibleWindow(): boolean {
  return BrowserWindow.getAllWindows().some(
    (w) => !w.isDestroyed() && w.isVisible(),
  );
}

function startProbing(): void {
  if (probeTimer) {
    return;
  }
  void runProbeOnce();
  probeTimer = setInterval(() => void runProbeOnce(), PROBE_INTERVAL_MS);
}

function stopProbing(): void {
  if (!probeTimer) {
    return;
  }
  clearInterval(probeTimer);
  probeTimer = null;
}

export function installConnectivityProbe(): () => Promise<void> {
  // Returns the probe's promise so the manual-retry IPC handler can await
  // completion before reporting the post-probe state back to the renderer.
  const runProbe = () => runProbeOnce();

  powerMonitor.on("suspend", stopProbing);
  powerMonitor.on("resume", () => startProbing());

  app.on("browser-window-focus", () => {
    if (!probeTimer) {
      startProbing();
    }
  });

  app.on("browser-window-blur", () => {
    if (!hasVisibleWindow()) {
      stopProbing();
    }
  });

  startProbing();
  return runProbe;
}
