import { Navigate } from "react-router";
import { useEffect, useState } from "react";
import { useAssistantRequest } from "@app/assistant/use-assistant-request";
import { assistantSelectionState } from "@app/assistant/assistant-selection";
import { RootHydrateFallback } from "@app/components/root-hydrate-fallback";
import { WelcomeScreen } from "@app/domains/onboarding/pages/welcome-screen";
import { nativeConfiguredOrigin } from "@app/runtime/self-hosted-servers";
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

/** Resume the host's saved assistant. An unauthenticated resolution is a
 * pairing problem EXCEPT on a native shell with no self-hosted origin
 * configured — a fresh install (or a wiped preference) has nothing to pair
 * against, so the welcome front door owns it and its CTAs hand off. The
 * bridge call composes the difference; off native (or on a skew-degraded
 * older shell) the answer is the pair page, the pre-bridge behavior. */

/** The unauthenticated landing: a native shell with no configured origin is
 * a fresh device — the welcome front door owns it (nothing to pair
 * against). Everything else keeps the pair page, the resolution arm's own
 * pairing problem. Renders nothing for the bridge call's beat, mirroring
 * the shell's PairRedirect. */
function UnauthenticatedLanding() {
  const [fresh, setFresh] = useState<boolean | null>(null);
  useEffect(() => {
    let disposed = false;
    void nativeConfiguredOrigin().then((verdict) => {
      if (!disposed) {
        setFresh(verdict.kind === "native" && !verdict.configured);
      }
    });
    return () => {
      disposed = true;
    };
  }, []);
  if (fresh === null) return null;
  if (fresh) return <WelcomeScreen />;
  return <Navigate to={routes.account.pair} replace />;
}

export function StartupPage() {
  const { state } = useAssistantRequest();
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
  if (state.status === "unauthenticated") return <UnauthenticatedLanding />;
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
