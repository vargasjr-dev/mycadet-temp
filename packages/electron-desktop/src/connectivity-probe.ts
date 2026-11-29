import { app, BrowserWindow, net, powerMonitor } from "electron";

import { findAssistant, getGatewayUrl } from "@mycadet/local-mode";
import { setBackendReachable } from "./status";

const PROBE_INTERVAL_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

let probeTimer: ReturnType<typeof setInterval> | null = null;
let probing = false;

/**
 * The active assistant's gateway healthz URL, or undefined when there is
 * nothing to probe: no entry at all, or one whose gateway address doesn't
 * resolve. The entry resolves through the consolidated `findAssistant`
 * (the active assistant, or the sole entry before a selection) and probes
 * through its recorded gateway address — loopback for on-machine
 * topologies, the paired https address for a `cadet connect import`-ed
 * remote, the platform edge for a cloud kind.
 */
function activeGatewayHealthz(): string | undefined {
  const entry = findAssistant();
  if (!entry) {
    return undefined;
  }
  try {
    return `${getGatewayUrl(entry)}/healthz`;
  } catch {
    return undefined;
  }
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
