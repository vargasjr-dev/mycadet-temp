import { Navigate, useSearchParams } from "react-router";

import { RouteErrorBoundary } from "@app/components/route-error-boundary";
import { RootHydrateFallback } from "@app/components/root-hydrate-fallback";
import { routes } from "@app/utils/routes";

import { AccountLayout } from "@app/domains/account/account-layout";

/**
 * Redirects legacy `/account/oauth/desktop-complete` to the canonical
 * `/account/oauth/complete`, preserving all query parameters. Older macOS
 * and iOS Capacitor builds have the old path baked in.
 */
function OAuthDesktopCompleteRedirect() {
  const [searchParams] = useSearchParams();
  const qs = searchParams.toString();
  return (
    <Navigate
      to={`${routes.account.oauth.complete}${qs ? `?${qs}` : ""}`}
      replace
    />
  );
}

/**
 * The whole /account route subtree: standalone auth pages, no app chrome.
 * Lazy-loaded — only needed for unauthenticated flows.
 *
 * The desktop shell composes this into its root route tree.
 */
export const accountRoute = {
  path: "/account",
  ErrorBoundary: RouteErrorBoundary,
  HydrateFallback: RootHydrateFallback,
  children: [
    {
      ErrorBoundary: RouteErrorBoundary,
      children: [
        {
          Component: AccountLayout,
          children: [
            {
              index: true,
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/account-page").then(
                    (m) => m.AccountPage,
                  ),
              },
            },
            {
              // Assistants management: the account's operator surfaces —
              // backups, upgrades, the export flow — for each assistant the
              // operator account holds. `assistants/:assistantId` deep-links
              // one assistant (the settings page's Manage Assistant button).
              path: "assistants/:assistantId?",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/assistants-page").then(
                    (m) => m.AssistantsPage,
                  ),
              },
            },
            {
              // The operator's profile: identity and the account's
              // assistant rows (the cloud app's profile page, rebundled).
              path: "profile",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/profile-page").then(
                    (m) => m.ProfilePage,
                  ),
              },
            },
            {
              // The Doctor as an account surface: reachable (and functional)
              // with the assistant's gateway completely offline.
              path: "doctor",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/doctor-page").then(
                    (m) => m.DoctorPage,
                  ),
              },
            },
            {
              path: "login",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/login-page").then(
                    (m) => m.LoginPage,
                  ),
              },
            },
            {
              path: "signup",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/signup-page").then(
                    (m) => m.SignupPage,
                  ),
              },
            },
            {
              path: "pair",
              ErrorBoundary: RouteErrorBoundary,
              HydrateFallback: RootHydrateFallback,
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/pairing-page").then(
                    (m) => m.PairingPage,
                  ),
              },
            },
            {
              path: "onboarding/welcome",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/welcome-screen").then(
                    (m) => m.WelcomeScreen,
                  ),
              },
            },
            {
              path: "onboarding/start",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/start-screen").then(
                    (m) => m.StartScreen,
                  ),
              },
            },
            {
              path: "onboarding/hosting",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/hosting-screen").then(
                    (m) => m.HostingScreen,
                  ),
              },
            },
            {
              path: "onboarding/connect",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/connect-screen").then(
                    (m) => m.ConnectScreen,
                  ),
              },
            },
            {
              path: "onboarding/vellum",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/vellum-migration-screen").then(
                    (m) => m.VellumMigrationScreen,
                  ),
              },
            },
            {
              path: "onboarding/api-key",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/api-key-screen").then(
                    (m) => m.ApiKeyScreen,
                  ),
              },
            },
            {
              path: "onboarding/hatching",
              lazy: {
                Component: () =>
                  import("@app/domains/onboarding/pages/hatching-screen").then(
                    (m) => m.HatchingScreen,
                  ),
              },
            },
            {
              path: "provider/callback",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/provider-callback-page").then(
                    (m) => m.ProviderCallbackPage,
                  ),
              },
            },
            {
              path: "provider/signup",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/provider-signup-page").then(
                    (m) => m.ProviderSignupPage,
                  ),
              },
            },
            {
              path: "password/reset",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/password-reset-page").then(
                    (m) => m.PasswordResetPage,
                  ),
              },
            },
            {
              path: "password/reset/key/:key",
              lazy: {
                Component: () =>
                  import("@app/domains/account/pages/password-reset-page").then(
                    (m) => m.PasswordResetPage,
                  ),
              },
            },
          ],
        },
        {
          path: "oauth/popup-complete",
          lazy: {
            Component: () =>
              import("@app/domains/account/pages/oauth-popup-complete-page").then(
                (m) => m.OAuthPopupCompletePage,
              ),
          },
        },
        {
          path: "oauth/complete",
          lazy: {
            Component: () =>
              import("@app/domains/account/pages/oauth-complete-page").then(
                (m) => m.OAuthCompletePage,
              ),
          },
        },
        {
          path: "oauth/desktop-complete",
          Component: OAuthDesktopCompleteRedirect,
        },
        {
          path: "cloud-callback",
          lazy: {
            Component: () =>
              import("@app/domains/account/pages/cloud-loopback-page").then(
                (m) => m.CloudLoopbackPage,
              ),
          },
        },
        {
          path: "select-assistant",
          lazy: {
            Component: () =>
              import("@app/domains/account/pages/select-assistant-screen").then(
                (m) => m.SelectAssistantScreen,
              ),
          },
        },
      ],
    },
  ],
};
