import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@mycadet/design-library";
import { Toaster } from "@mycadet/design-library/components/toast";
import { useEffect, useState, type ReactNode } from "react";

import { ProfileQuickAddProvider } from "@/components/profile-quick-add-provider";
import { useNativeLaunchScreenReady } from "@/hooks/use-native-launch-screen-ready";
import { installAssetQueryDiagnostics } from "@/lib/asset-query-diagnostics";
import { installQueryPressureProbe } from "@/lib/commit-pressure";
import { useRequestScopeKey } from "@/stores/request-scope";
import { queryRetryDelay, shouldRetryQuery } from "@/utils/query-retry";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
      },
    },
  });
}

function AuthScopedQueryClientProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => createQueryClient());
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function RequestScopedQueryClientProvider({
  children,
  scopeKey,
}: {
  children: ReactNode;
  scopeKey: string;
}) {
  const [queryClient] = useState(() => createQueryClient());
  // Query notifications re-render through `useSyncExternalStore`, so they are
  // part of the same commit traffic as the chat route's timer-driven updates.
  // Only this client is probed: it is the one the conversation route's queries
  // live under, and the auth-scoped client above serves a handful of
  // low-frequency reads.
  useEffect(() => installQueryPressureProbe(queryClient), [queryClient]);
  useEffect(() => {
    return installAssetQueryDiagnostics(queryClient, scopeKey);
  }, [queryClient, scopeKey]);
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function ScopeKeyedQueryClientProvider({ children }: { children: ReactNode }) {
  // The key recomputes whenever the identity behind the cache moves, so a
  // response is never read as the answer for an identity that replaced it.
  // Read through the shared scope hook, so a consumer that compares a result
  // against the scope it was produced under cannot drift from this boundary.
  const scopeKey = useRequestScopeKey();

  return (
    <RequestScopedQueryClientProvider key={scopeKey} scopeKey={scopeKey}>
      <ProfileQuickAddProvider>{children}</ProfileQuickAddProvider>
    </RequestScopedQueryClientProvider>
  );
}

export function AppProviders({ children }: { children: ReactNode }) {
  useNativeLaunchScreenReady();

  return (
    <TooltipProvider delayDuration={200} skipDelayDuration={300}>
      <AuthScopedQueryClientProvider>
        <ScopeKeyedQueryClientProvider>
          {children}
        </ScopeKeyedQueryClientProvider>
      </AuthScopedQueryClientProvider>
      {/* Single app-wide toast outlet. Sonner only renders toasts when a
          <Toaster /> is mounted in the tree; without this every `toast.*`
          call (profile/provider create confirmations, "Assistant retired",
          email/save success, etc.) silently no-ops. Kept outside the
          auth/org scope-keyed providers so it survives user/org switches. */}
      <Toaster />
    </TooltipProvider>
  );
}
