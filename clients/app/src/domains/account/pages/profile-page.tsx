import { ChevronRight, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { useTranslation } from "@app/i18n";
import { AccountHeading } from "@app/components/account/account-form";
import { AccountShell } from "@app/components/account/account-shell";
import { Button } from "@design/components/button";
import {
  PROVIDER_CALLBACK_URL,
  PROVIDER_ID,
} from "@app/domains/account/provider";
import { startAuthFlow } from "@app/lib/auth/auth-flow";
import {
  useAuthStore,
  useIsAuthenticated,
  useIsSessionInitializing,
} from "@app/stores/auth-store";
import { useAssistantChoices } from "@app/assistant/use-assistant-choices";
import {
  fetchAccountSubscription,
  fetchAccountWaitlist,
  type AccountSubscription,
} from "@app/domains/account/account-api";
import { routes } from "@app/utils/routes";

/**
 * The account's profile page — the bundle's take on the cloud profile:
 * who the operator is, the assistants the account holds (each row
 * opening its management surface), and the account-level reads (plan,
 * waitlist) dialed through the operator layer.
 */
export function ProfilePage() {
  const { t } = useTranslation("account");
  const isAuthenticated = useIsAuthenticated();
  const isSessionInitializing = useIsSessionInitializing();
  const user = useAuthStore.use.user();
  const [signingIn, setSigningIn] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSignIn = async () => {
    setErrorMessage(null);
    setSigningIn(true);
    try {
      await startAuthFlow(PROVIDER_ID, PROVIDER_CALLBACK_URL);
    } catch {
      setErrorMessage(t("profilePage.signInRequired"));
      setSigningIn(false);
    }
  };

  if (isSessionInitializing) {
    return (
      <AccountShell>
        <AccountHeading title={t("profilePage.title")} />
        <p className="text-center text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("profilePage.loading")}
        </p>
      </AccountShell>
    );
  }

  if (!isAuthenticated) {
    return (
      <AccountShell>
        <AccountHeading
          title={t("profilePage.title")}
          subtitle={t("profilePage.signInRequired")}
        />
        {errorMessage && (
          <p className="text-center text-sm text-[var(--system-negative-strong)]">
            {errorMessage}
          </p>
        )}
        <Button
          variant="primary"
          onClick={() => void handleSignIn()}
          disabled={signingIn}
          className="w-full"
        >
          {t("profilePage.signIn")}
        </Button>
      </AccountShell>
    );
  }

  return (
    <AccountShell>
      <AccountHeading
        title={t("profilePage.title")}
        subtitle={t("profilePage.subtitle")}
      />
      <div className="flex flex-col gap-5">
        <Link
          to={routes.account.root}
          className="self-start text-sm text-[var(--content-secondary)] no-underline transition-colors hover:text-[var(--content-default)]"
        >
          {t("profilePage.backToAccount")}
        </Link>
        <ProfileCard label={t("profilePage.accountSection")}>
          <DetailRow label={t("profilePage.name")} value={displayName(user)} />
          <DetailRow label={t("profilePage.email")} value={user?.email} />
          <DetailRow label={t("profilePage.userId")} value={user?.id} mono />
        </ProfileCard>
        <AssistantsCard />
        <SubscriptionCard />
      </div>
    </AccountShell>
  );
}

function displayName(user: ReturnType<typeof useAuthStore.use.user>): string {
  if (!user) return "—";
  const name = [user.firstName, user.lastName].filter(Boolean).join(" ");
  return name || user.username || user.email || "—";
}

function ProfileCard({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-[var(--border-base)] p-5">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-[var(--content-tertiary)]">
        {label}
      </h2>
      <div className="flex flex-col gap-2.5">{children}</div>
    </section>
  );
}

function DetailRow({
  label,
  value,
  mono,
}: {
  label: string;
  value?: string | null;
  mono?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-body-medium-lighter text-[var(--content-tertiary)]">
        {label}
      </span>
      <span
        className={`break-all text-right text-body-medium-lighter text-[var(--content-default)]${
          mono ? " font-mono text-sm" : ""
        }`}
      >
        {value || "—"}
      </span>
    </div>
  );
}

function SubscriptionCard() {
  const { t } = useTranslation("account");
  const [subscription, setSubscription] = useState<AccountSubscription | null>(
    null,
  );
  const [waitlisted, setWaitlisted] = useState(false);
  const [readable, setReadable] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      const [sub, waitlist] = await Promise.all([
        fetchAccountSubscription(),
        fetchAccountWaitlist(),
      ]);
      if (!live) return;
      if (sub.ok) {
        setSubscription(sub.data);
        setReadable(true);
      }
      if (waitlist.ok && waitlist.data.waitlisted) setWaitlisted(true);
    })();
    return () => {
      live = false;
    };
  }, []);

  if (!readable) return null;
  return (
    <ProfileCard label={t("profilePage.subscriptionSection")}>
      <DetailRow
        label={t("profilePage.planLabel")}
        value={
          subscription?.plan ??
          (waitlisted ? t("profilePage.noSubscription") : null)
        }
      />
      {waitlisted && (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("profilePage.waitlistNotice")}
        </p>
      )}
    </ProfileCard>
  );
}

function AssistantsCard() {
  const { t } = useTranslation("account");
  const { state, retry } = useAssistantChoices();

  return (
    <ProfileCard label={t("profilePage.assistantsSection")}>
      {state.status === "loading" ? (
        <div className="flex items-center gap-2 text-body-medium-lighter text-[var(--content-tertiary)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("profilePage.loading")}
        </div>
      ) : state.status === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
            {t("profilePage.assistantsLoadFailed")}
          </p>
          <Button variant="outlined" onClick={retry}>
            {t("profilePage.retry")}
          </Button>
        </div>
      ) : state.status === "unauthenticated" ? (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("profilePage.assistantsUnauthenticated")}
        </p>
      ) : state.status === "selection" && state.assistants.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          {state.assistants.map((assistant) => (
            <Link
              key={assistant.id}
              to={routes.account.assistantDetail(assistant.id)}
              className="flex items-center justify-between gap-4 rounded-lg border border-[var(--border-base)] p-3 no-underline transition-colors hover:bg-[var(--surface-lift)]"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-body-medium text-[var(--content-default)]">
                  {assistant.name}
                </span>
                {assistant.created && (
                  <span className="text-body-medium-lighter text-[var(--content-tertiary)]">
                    {t("profilePage.hatched")}{" "}
                    {new Date(assistant.created).toLocaleDateString(undefined, {
                      year: "numeric",
                      month: "long",
                      day: "numeric",
                    })}
                  </span>
                )}
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-[var(--content-tertiary)]" />
            </Link>
          ))}
          <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
            {t("profilePage.manageHint")}
          </p>
        </div>
      ) : (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("profilePage.assistantsEmpty")}
        </p>
      )}
    </ProfileCard>
  );
}
