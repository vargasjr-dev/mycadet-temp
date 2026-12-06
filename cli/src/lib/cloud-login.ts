/**
 * Cadet Cloud login session machinery — the hosted device flow (the CLI
 * opens the cloud's landing page with a temporary code, the user approves
 * it in the browser, the CLI polls until the code is bound) and the
 * post-login local-assistant registration/injection half of the desktop
 * app's LocalAssistantBootstrapService flow. Shared by the `cadet login`
 * command and `cadet hatch` (which completes a Cadet Cloud login when the
 * user picks that provider).
 */

import { pollingCloudLogin } from "./cloud-login-poll.js";
import { fetchCurrentUser, readCloudToken } from "@mycadet/local-mode";
import { getCloudBaseUrl } from "@mycadet/shared";

import { openBrowser } from "./open-browser.js";
import { saveCloudToken } from "./cloud-client.js";


/** Hosted device-flow login — dials Cadet Cloud's current origin. The CLI
 * opens the cloud's landing page (which carries the temporary code) in the
 * browser; the user approves there; the CLI polls until the cloud binds
 * the session to the code. No loopback listener, no WorkOS redirect
 * allowlist involvement — the browser only ever visits the cloud's own
 * origin. */
export async function deviceFlowLogin(): Promise<string> {
  return pollingCloudLogin(getCloudBaseUrl(), {
    onStarted: (verificationUri, userCode) => {
      console.log("Opening browser for login...");
      console.log(
        `If the browser doesn't open, visit: ${verificationUri}`,
      );
      console.log(`Approve code ${userCode} to log in.`);
      openBrowser(verificationUri);
    },
  });
}

export interface CloudLoginSession {
  token: string;
  user: { id: string; email: string };
}

/**
 * Interactive Cadet Cloud login, reusable beyond `cadet login` (e.g. `cadet
 * hatch` when the user picks the Cadet Cloud provider). Returns the stored
 * session when one is already valid; otherwise runs the browser PKCE flow,
 * validates the resulting token, and persists it.
 */
export async function ensureCloudLoginInteractive(): Promise<CloudLoginSession> {
  const existingToken = readCloudToken();
  if (existingToken) {
    try {
      const user = await fetchCurrentUser(existingToken);
      return { token: existingToken, user };
    } catch {
      // Stale/invalid — fall through to a fresh browser login.
    }
  }

  const token = await deviceFlowLogin();
  const user = await fetchCurrentUser(token);
  saveCloudToken(token);
  return { token, user };
}

/**
 * TLS failures surface as opaque messages like "unknown certificate
 * verification error" from Bun's fetch. Translate the recognizable ones into
 * something actionable — most commonly the cloud host's managed
 * certificate is still provisioning.
 */
export function describeLoginError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const tlsish = /certificate|tls|ssl|unable to verify|self-signed/i.test(raw);
  if (!tlsish) return raw;
  return (
    `Cadet Cloud is unreachable (${raw}). This usually means ` +
    `${getCloudBaseUrl()}'s TLS certificate is missing or still provisioning. ` +
    "Retry in a few minutes, or point CADET_CLOUD_URL at a reachable host."
  );
}
