import { ArrowLeft, Camera } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import {
  cancelAssistantPairing,
  pollAssistantPairing,
  startAssistantPairing,
} from "@app/assistant/operations";
import { assistantSelectionState } from "@app/assistant/assistant-selection";
import { writeSelectedAssistantId } from "@app/assistant/selected-assistant-storage";
import { AccountShell } from "@app/components/account/account-shell";
import { SETUP_NAVIGATE } from "@app/domains/onboarding/onboarding-navigation";
import { useTranslation } from "@app/i18n";
import { routes } from "@app/utils/routes";
import { pairingAddressFromScan } from "@app/utils/pairing-qr";
import { isPairingQrScanAvailable, scanPairingQr } from "@app/utils/qr-scan";
import { isRetryablePairingReason } from "@mycadet/service-contracts/remote-web-pairing";
import { Button } from "@mycadet/design-library/components/button";
import { Input } from "@mycadet/design-library/components/input";

/**
 * 16px inputs under the compact `touch-mobile` guard (width < 48rem and
 * `pointer: coarse`) so iOS Safari doesn't zoom the field on focus. LUM-2597.
 */
const MOBILE_INPUT_NO_ZOOM = "touch-mobile:text-[16px]";

/** Fallback when a host returns no usable message of its own. */
const PAIRING_FALLBACK_ERROR = "Pairing failed. Please try again.";

type ConnectPhase = "input" | "pairing" | "error";

/**
 * The funnel's "connect to existing" step: pair this device with an
 * assistant already running on another machine, the in-app port of
 * `cadet connect import`. The exchange runs in the serving host's trusted
 * process — this screen holds the pasted address, the approval code to
 * carry to the other machine, and the poll until the entry registers; it
 * never sees a credential. On `imported` the entry is on this machine and
 * selected, so the walk hands off to the assistant page exactly as a
 * hatch does.
 */
export function ConnectScreen() {
  const { t } = useTranslation("account");
  const navigate = useNavigate();

  const [phase, setPhase] = useState<ConnectPhase>("input");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  // The camera adornment offers itself only where a scanner actually runs:
  // the skew check resolves once on mount (an older shell or a non-native
  // boot keeps the plain paste field).
  const [scanAvailable, setScanAvailable] = useState(false);
  const [scanning, setScanning] = useState(false);

  useEffect(() => {
    let live = true;
    void isPairingQrScanAvailable().then((available) => {
      if (live) {
        setScanAvailable(available);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  // A scan captures the address the way a paste would: the payload is
  // converted to the pairing address (both QR flavors) and left in the
  // field for the user to confirm with the Connect button — the same
  // confirm-your-address beat the connect dialog's deep-link prefill uses.
  // A foreign QR refuses with the screen's normal error surface.
  const onScanQr = async () => {
    setScanning(true);
    const result = await scanPairingQr();
    setScanning(false);
    if (result.kind !== "scanned") {
      return;
    }
    const scanned = pairingAddressFromScan(result.raw);
    if (scanned === null) {
      setError(t("connectScreen.scanRejected"));
      setPhase("error");
      return;
    }
    setError(null);
    setPhase("input");
    setAddress(scanned);
  };

  // Poll cadence and deadline live in refs: the loop reads the latest
  // host-named values without re-mounting the effect mid-session.
  const pollAfterMsRef = useRef(3000);
  const expiresAtMsRef = useRef(Number.POSITIVE_INFINITY);

  const onStart = async () => {
    const trimmed = address.trim();
    if (!trimmed) {
      return;
    }
    const started = await startAssistantPairing(trimmed);
    if (!started.ok) {
      setError(started.error ?? PAIRING_FALLBACK_ERROR);
      setPhase("error");
      return;
    }
    pollAfterMsRef.current = started.intervalSeconds * 1000;
    expiresAtMsRef.current = Number.isFinite(Date.parse(started.expiresAt))
      ? Date.parse(started.expiresAt)
      : Number.POSITIVE_INFINITY;
    setPendingCode(started.userCode);
    setHandle(started.handle);
    setPhase("pairing");
  };

  const onRetry = () => {
    setError(null);
    setPendingCode(null);
    setHandle(null);
    setPhase("input");
  };

  // One live pairing session at a time: leaving the screen (or retrying)
  // drops the pending session, so its code cannot be exchanged later. A
  // spent handle cancels quietly.
  useEffect(() => {
    const live = handle;
    return () => {
      if (live) {
        void cancelAssistantPairing(live);
      }
    };
  }, [handle]);

  useEffect(() => {
    if (phase !== "pairing" || !handle) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      const result = await pollAssistantPairing(handle);
      if (cancelled) {
        return;
      }
      if (!result.ok) {
        // A retryable refusal (transport, gateway hiccup) keeps polling
        // until the host's own deadline, mirroring the CLI's import; a
        // settled refusal (expired, denied, refused registration) surfaces.
        const retryable =
          isRetryablePairingReason(result.reason) &&
          Date.now() < expiresAtMsRef.current;
        if (retryable) {
          timer = setTimeout(poll, pollAfterMsRef.current);
          return;
        }
        setError(result.error ?? PAIRING_FALLBACK_ERROR);
        setPhase("error");
        return;
      }
      if (result.status === "pending") {
        pollAfterMsRef.current = result.intervalSeconds * 1000;
        expiresAtMsRef.current = Number.isFinite(Date.parse(result.expiresAt))
          ? Date.parse(result.expiresAt)
          : expiresAtMsRef.current;
        timer = setTimeout(poll, result.intervalSeconds * 1000);
        return;
      }
      // Imported: the entry registered host-side. Select it and hand off
      // the way a completed hatch does — the walk is done.
      writeSelectedAssistantId(result.assistantId);
      void navigate(routes.assistant, {
        ...SETUP_NAVIGATE,
        state: assistantSelectionState(result.assistantId),
      });
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [phase, handle, navigate]);

  const onBack = () => {
    void navigate(routes.account.onboarding.hosting, SETUP_NAVIGATE);
  };

  return (
    <AccountShell>
      <div className="flex w-full flex-col items-center text-center text-[var(--content-default)]">
        <h1 className="text-3xl font-semibold tracking-tight">
          {t("connectScreen.title")}
        </h1>
        <p className="mt-3 text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("connectScreen.body")}
        </p>

        {phase === "pairing" ? (
          <div className="mt-8 w-full" aria-live="polite">
            {pendingCode && (
              <div className="flex flex-col items-center gap-2">
                <span className="text-body-medium-default text-[var(--content-secondary)]">
                  {t("connectScreen.approveTitle")}
                </span>
                <span
                  className="rounded-lg border border-[var(--border-base)] bg-[var(--surface-lift)] px-6 py-3 font-mono text-2xl tracking-[0.3em]"
                  data-testid="pairing-code"
                >
                  {pendingCode}
                </span>
              </div>
            )}
            <p className="mt-4 text-body-medium-lighter text-[var(--content-tertiary)]">
              {t("connectScreen.waiting")}
            </p>
          </div>
        ) : (
          <div className="mt-8 flex w-full flex-col gap-3">
            {phase === "error" && error && (
              <p
                role="alert"
                className="text-body-medium-default text-[var(--system-negative-strong)]"
              >
                {error}
              </p>
            )}
            <label
              htmlFor="connect-address"
              className="text-left text-body-medium-default text-[var(--content-secondary)]"
            >
              {t("connectScreen.addressLabel")}
            </label>
            <div className="relative w-full">
              <Input
                id="connect-address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder={t("connectScreen.addressPlaceholder")}
                // Left-aligned monospace: the screen's centered text would
                // otherwise inherit into the field, so a long pasted URL
                // centers and reads as cut off at both ends. Monospace keeps
                // the host and path countable while scanning by eye.
                className={`w-full text-left font-mono ${
                  scanAvailable ? "pr-12" : ""
                } ${MOBILE_INPUT_NO_ZOOM}`}
                autoFocus
              />
              {scanAvailable && (
                <button
                  type="button"
                  aria-label={t("connectScreen.scanQr")}
                  data-testid="connect-scan-qr"
                  disabled={scanning}
                  className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-[var(--content-tertiary)] transition-colors hover:text-[var(--content-secondary)] disabled:opacity-50"
                  onClick={() => void onScanQr()}
                >
                  <Camera className="h-5 w-5" aria-hidden />
                </button>
              )}
            </div>
            <Button
              variant="primary"
              size="large"
              fullWidth
              disabled={!address.trim()}
              onClick={() => void onStart()}
            >
              {t("actions.connect")}
            </Button>
          </div>
        )}

        <div className="mt-8">
          <Button
            variant="ghost"
            size="compact"
            className="text-[var(--content-tertiary)]"
            leftIcon={<ArrowLeft />}
            onClick={phase === "error" ? onRetry : onBack}
          >
            {phase === "error" ? t("actions.tryAgain") : t("actions.back")}
          </Button>
        </div>
      </div>
    </AccountShell>
  );
}
