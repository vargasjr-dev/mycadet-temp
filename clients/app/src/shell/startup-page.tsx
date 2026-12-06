import { Navigate } from "react-router";
import { useEffect, useState } from "react";
import { useAssistantRequest } from "@app/assistant/use-assistant-request";
import { assistantSelectionState } from "@app/assistant/assistant-selection";
import { RootHydrateFallback } from "@app/components/root-hydrate-fallback";
import { WelcomeScreen } from "@app/domains/onboarding/pages/welcome-screen";
import { routes } from "@app/utils/routes";

/** "checking" while the desktop bridge probes for a pending vellum root. */
type VellumOffer = "checking" | "offer" | "none";

/**
 * The desktop app detects a pending vellum migration and navigates
 * straight to the migration screen — before any other screen an upgrader
 * would see. Web builds have no bridge and resolve to "none" at once.
 */
function useVellumOffer(): VellumOffer {
  const [offer, setOffer] = useState<VellumOffer>(() =>
    window.cadet?.vellumMigration ? "checking" : "none",
  );
  useEffect(() => {
    if (offer !== "checking") return;
    let disposed = false;
    // The engine owns the offer's state machine — machines that migrated
    // (the CLI's own runs included) or declined for good read quiet, and a
    // this-launch decline or failed run reads quiet until the next app
    // start. The renderer only relays the verdict.
    void window.cadet?.vellumMigration
      ?.get()
      .catch(() => null)
      .then((probe) => {
        if (!disposed) setOffer(probe?.status === "offer" ? "offer" : "none");
      });
    return () => {
      disposed = true;
    };
  }, [offer]);
  return offer;
}

/** Resume the host's saved assistant. An empty host and an unauthenticated
 * one both land on the welcome front door: no local config means a first
 * run (or a lapsed session), not a pairing problem — the iOS native shell's
 * own first-launch routing makes the same call ("the pair page is a dead
 * end that assumes a self-hosted host printing pairing codes"). The
 * welcome's CTAs own what follows. */export function StartupPage() {
  const { state } = useAssistantRequest({});
  const offer = useVellumOffer();

  if (offer === "checking" || state.status === "loading") {
    return <RootHydrateFallback />;
  }
  if (offer === "offer") {
    return <Navigate to={routes.account.onboarding.vellum} replace />;
  }
  if (state.status === "empty") return <WelcomeScreen />;
  if (state.status === "selection") {
    return <Navigate to={routes.account.selectAssistant} replace />;
  }
  if (state.status === "unauthenticated") return <WelcomeScreen />;
  return (
    <Navigate
      to={routes.assistant}
      replace
      state={
        state.status === "ready"
          ? assistantSelectionState(state.assistant.id)
          : undefined
      }
    />
  );
}
