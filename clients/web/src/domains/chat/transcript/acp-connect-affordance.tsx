import { Button } from "@mycadet/design-library/components/button";
import { Input } from "@mycadet/design-library/components/input";
import { Check, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AcpAgentIcon } from "@/domains/chat/components/acp-run-inline-card/acp-agent-icon";
import { useInteractionStore } from "@/domains/chat/interaction-store";
import { isClaudeConnected } from "@/hooks/connect-claude-api";
import {
  useConnectClaude,
  type UseConnectClaudeResult,
} from "@/hooks/use-connect-claude";
import { useTranslation } from "@/i18n";
import { useSupportsAcpConnect } from "@/lib/backwards-compat/use-supports-acp-connect";
import { recordLifecycleDiagnostic } from "@/lib/diagnostics";
import { isElectron } from "@/runtime/is-electron";

export function AcpConnectAffordance({
  assistantId,
}: {
  assistantId: string | null | undefined;
}) {
  const supported = useSupportsAcpConnect(assistantId);
  if (!supported || !assistantId) {
    // This assistant's daemon is too old to serve the Connect routes (scoped to
    // the rendered assistant so a version-skew switch can't 404), or no active
    // assistant yet → plain error rendering.
    return null;
  }
  return <AcpConnectAffordanceInner assistantId={assistantId} />;
}

function AcpConnectAffordanceInner({ assistantId }: { assistantId: string }) {
  const connection = useConnectClaude(assistantId);
  const [pastedCode, setPastedCode] = useState("");
  const [alreadyConnected, setAlreadyConnected] = useState(false);
  const reason = useInteractionStore(
    (state) => state.pendingAcpConnect?.reason ?? "missing",
  );

  useEffect(() => {
    if (reason === "auth_required") {
      return;
    }
    let cancelled = false;
    void isClaudeConnected(assistantId)
      .then((connected) => {
        if (!cancelled && connected) {
          setAlreadyConnected(true);
        }
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [assistantId, reason]);

  useEffect(() => {
    if (!alreadyConnected || connection.phase !== "idle") {
      return;
    }
    // Leave a breadcrumb: the card flashing and vanishing is otherwise silent,
    // and a self-heal dismissal next to a fresh missing-token failure is the
    // signature of a status/spawn predicate mismatch. It goes in the durable
    // lifecycle ring because streaming floods the high-volume ring, which then
    // evicts within minutes, and the breadcrumb has to survive until a feedback
    // bundle is captured.
    const store = useInteractionStore.getState();
    recordLifecycleDiagnostic("acp_connect_self_heal_dismiss", {
      assistantId,
      toolUseId: store.pendingAcpConnect?.toolUseId ?? null,
      reason: store.pendingAcpConnect?.reason ?? "missing",
    });
    store.dismissAcpConnect();
  }, [alreadyConnected, assistantId, connection.phase]);

  const flowActive =
    connection.phase === "starting" ||
    connection.phase === "awaiting_capture" ||
    connection.phase === "awaiting_paste" ||
    connection.phase === "exchanging" ||
    connection.phase === "connected";
  useEffect(() => {
    useInteractionStore.getState().setAcpConnectFlowActive(flowActive);
    return () => {
      useInteractionStore.getState().setAcpConnectFlowActive(false);
    };
  }, [flowActive]);

  const continuedRef = useRef(false);
  useEffect(() => {
    if (connection.phase === "connected" && !continuedRef.current) {
      continuedRef.current = true;
      useInteractionStore.getState().requestAcpContinue();
    }
  }, [connection.phase]);

  if (alreadyConnected && connection.phase === "idle") {
    return null;
  }

  // The daemon has the final say on loopback (one-step) vs manual (two-step): a
  // containerized/cloud assistant forces manual even in the desktop app, whose
  // localhost callback can't reach the pod. So once the flow starts and the
  // daemon reports its `mode`, trust that; before the first click, guess from
  // the host (`isElectron()` ⇒ likely loopback). The guess self-corrects the
  // instant `mode` resolves, so the desktop app on a cloud assistant lands on
  // the paste step instead of a dead one-step "waiting" state with no input.
  const oneStep = connection.mode
    ? connection.mode === "loopback"
    : isElectron();

  const handleDismiss = () => {
    useInteractionStore.getState().dismissAcpConnect({ persist: true });
  };

  return oneStep ? (
    <OneStepCard connection={connection} onDismiss={handleDismiss} />
  ) : (
    <TwoStepCard
      connection={connection}
      pastedCode={pastedCode}
      onPastedCodeChange={setPastedCode}
      onDismiss={handleDismiss}
    />
  );
}

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------

function BrandIcon() {
  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-base)]">
      <AcpAgentIcon agent="claude" className="h-5 w-5 shrink-0" />
    </div>
  );
}

function Title() {
  const { t } = useTranslation("chat");
  return (
    <div className="text-title-small text-[var(--content-strong)]">
      {t("acpConnectAffordance.title")}
    </div>
  );
}

function ConnectActions({
  canConnect,
  busy,
  phase,
  onConnect,
  onDismiss,
  connectLabel,
  dismissLabel,
}: {
  canConnect: boolean;
  busy: boolean;
  phase: UseConnectClaudeResult["phase"];
  onConnect: () => void;
  onDismiss?: () => void;
  connectLabel: string;
  dismissLabel: string;
}) {
  const canDismiss = Boolean(onDismiss) && phase !== "connected";
  return (
    <div className="flex shrink-0 items-center gap-2">
      {canDismiss ? (
        <Button variant="ghost" onClick={onDismiss}>
          {dismissLabel}
        </Button>
      ) : null}
      {canConnect ? (
        <Button variant="primary" onClick={onConnect}>
          {connectLabel}
        </Button>
      ) : busy ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--content-tertiary)]" />
      ) : phase === "connected" ? (
        <Check className="h-5 w-5 shrink-0 text-[var(--system-positive-strong)]" />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// One-step (desktop / loopback): compact single row
// ---------------------------------------------------------------------------

// Exported (with TwoStepCard) for Storybook, which drives the pure-props cards
// directly; production callers stay within this file.
export function OneStepCard({
  connection,
  onDismiss,
}: {
  connection: UseConnectClaudeResult;
  onDismiss?: () => void;
}) {
  const { phase, error, connect } = connection;
  const { t } = useTranslation("chat");

  const subtitle =
    phase === "error"
      ? (error ?? t("acpConnectAffordance.errorFallback"))
      : phase === "starting"
        ? t("acpConnectAffordance.subtitleStarting")
        : phase === "awaiting_capture" || phase === "awaiting_paste"
          ? t("acpConnectAffordance.subtitleWaiting")
          : phase === "exchanging"
            ? t("acpConnectAffordance.subtitleExchanging")
            : phase === "connected"
              ? t("acpConnectAffordance.subtitleConnected")
              : t("acpConnectAffordance.subtitleIdle");

  const subtitleColor =
    phase === "error"
      ? "text-[var(--system-negative-strong)]"
      : phase === "connected"
        ? "text-[var(--system-positive-strong)]"
        : "text-[var(--content-quiet)]";

  const canConnect = phase === "idle" || phase === "error";
  const busy =
    phase === "starting" ||
    phase === "awaiting_capture" ||
    phase === "awaiting_paste" ||
    phase === "exchanging";

  return (
    <div
      data-testid="acp-connect-affordance"
      className="mt-2 flex items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-base)] px-3 py-2.5 shadow-sm"
    >
      <BrandIcon />
      <div className="min-w-0 flex-1">
        <Title />
        <div className={`text-body-medium-lighter ${subtitleColor}`}>
          {subtitle}
        </div>
      </div>

      <ConnectActions
        canConnect={canConnect}
        busy={busy}
        phase={phase}
        onConnect={() => void connect()}
        onDismiss={onDismiss}
        connectLabel={t("acpConnectAffordance.connectButton")}
        dismissLabel={t("acpConnectAffordance.dismissButton")}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Two-step (browser / cloud): the same compact row, plus a paste step
// ---------------------------------------------------------------------------

export function TwoStepCard({
  connection,
  pastedCode,
  onPastedCodeChange,
  onDismiss,
}: {
  connection: UseConnectClaudeResult;
  pastedCode: string;
  onPastedCodeChange: (value: string) => void;
  onDismiss?: () => void;
}) {
  const { phase, error, connect, submitPastedCode } = connection;
  const { t } = useTranslation("chat");

  // A failed exchange (bad/expired code, 400) returns to `awaiting_paste` with
  // an error set; surface it in the subtitle so Save doesn't look like a no-op.
  // The input keeps its value for a retry.
  const subtitle =
    phase === "error"
      ? (error ?? t("acpConnectAffordance.errorFallback"))
      : phase === "starting"
        ? t("acpConnectAffordance.subtitleStarting")
        : phase === "awaiting_capture"
          ? t("acpConnectAffordance.subtitleWaiting")
          : phase === "exchanging"
            ? t("acpConnectAffordance.subtitleExchanging")
            : phase === "awaiting_paste"
              ? (error ?? t("acpConnectAffordance.subtitlePaste"))
              : phase === "connected"
                ? t("acpConnectAffordance.subtitleConnected")
                : t("acpConnectAffordance.subtitleIdle");

  const subtitleColor =
    phase === "error" || (phase === "awaiting_paste" && error)
      ? "text-[var(--system-negative-strong)]"
      : phase === "connected"
        ? "text-[var(--system-positive-strong)]"
        : "text-[var(--content-quiet)]";

  const canConnect = phase === "idle" || phase === "error";
  const busy =
    phase === "starting" ||
    phase === "awaiting_capture" ||
    phase === "exchanging";

  return (
    <div
      data-testid="acp-connect-affordance"
      className="mt-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-base)] px-3 py-2.5 shadow-sm"
    >
      <div className="flex items-center gap-3">
        <BrandIcon />
        <div className="min-w-0 flex-1">
          <Title />
          <div className={`text-body-medium-lighter ${subtitleColor}`}>
            {subtitle}
          </div>
        </div>

        <ConnectActions
          canConnect={canConnect}
          busy={busy}
          phase={phase}
          onConnect={() => void connect()}
          onDismiss={onDismiss}
          connectLabel={t("acpConnectAffordance.connectButton")}
          dismissLabel={t("acpConnectAffordance.dismissButton")}
        />
      </div>

      {phase === "awaiting_paste" ? (
        <div className="mt-3 flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Input
              type="password"
              value={pastedCode}
              onChange={(e) => onPastedCodeChange(e.target.value)}
              placeholder={t("acpConnectAffordance.pastePlaceholder")}
              fullWidth
            />
          </div>
          <Button
            variant="primary"
            disabled={!pastedCode.trim()}
            onClick={() => void submitPastedCode(pastedCode)}
          >
            {t("acpConnectAffordance.saveButton")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
