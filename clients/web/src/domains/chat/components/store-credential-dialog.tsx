import { useLayoutEffect, useRef } from "react";
import {
  isCompletePrivateKeyBlock,
  PRIVATE_KEY_LABEL,
  type DetectedSecret,
} from "@mycadet/service-contracts/secret-detection";
import { useTranslation } from "@/i18n";

import { AddCredentialModal } from "@/components/add-credential-modal";
import { useComposerStore } from "@/domains/chat/composer-store";

/** Vault slot (service + field) a detected secret is stored under. */
export interface CredentialSlot {
  service: string;
  field: string;
}

const UNKNOWN_SLOT: CredentialSlot = { service: "", field: "" };

const SLOT_BY_DETECTION_LABEL: Record<string, CredentialSlot> = {
  "AWS Access Key": { service: "aws", field: "access_key_id" },
  "GitHub Token": { service: "github", field: "token" },
  "GitHub Fine-Grained PAT": { service: "github", field: "token" },
  "GitLab Token": { service: "gitlab", field: "token" },
  "Stripe Secret Key": { service: "stripe", field: "secret_key" },
  "Stripe Restricted Key": { service: "stripe", field: "restricted_key" },
  // Link's OAuth tokens normally live on the connection, not here. They are
  // mapped anyway because Link documents driving link-cli from a hand-exported
  // LINK_ACCESS_TOKEN, so one can reach the composer as a pasted string.
  "Link Access Token": { service: "stripe_link", field: "access_token" },
  "Link Refresh Token": { service: "stripe_link", field: "refresh_token" },
  // Slack channel credentials live under `slack_channel`; the bare `slack`
  // provider is the OAuth integration, whose token is held on its connection
  // rather than in the credential store.
  "Slack Bot Token": { service: "slack_channel", field: "bot_token" },
  "Slack User Token": { service: "slack_channel", field: "user_token" },
  "Slack App Token": { service: "slack_channel", field: "app_token" },
  "Telegram Bot Token": { service: "telegram", field: "bot_token" },
  "Anthropic API Key": { service: "anthropic", field: "api_key" },
  "OpenAI API Key": { service: "openai", field: "api_key" },
  "OpenAI Project Key": { service: "openai", field: "api_key" },
  "Google API Key": { service: "google", field: "api_key" },
  "Google OAuth Client Secret": {
    service: "google",
    field: "oauth_client_secret",
  },
  "Twilio API Key": { service: "twilio", field: "api_key" },
  "SendGrid API Key": { service: "sendgrid", field: "api_key" },
  "Mailgun API Key": { service: "mailgun", field: "api_key" },
  "npm Token": { service: "npm", field: "token" },
  "PyPI API Token": { service: "pypi", field: "api_token" },
  "Linear API Key": { service: "linear", field: "api_key" },
  "Notion Integration Token": {
    service: "notion",
    field: "integration_token",
  },
  "OpenRouter API Key": { service: "openrouter", field: "api_key" },
  "Vercel AI Gateway API Key": {
    service: "vercel",
    field: "ai_gateway_api_key",
  },
  "Fireworks API Key": { service: "fireworks", field: "api_key" },
  "Perplexity API Key": { service: "perplexity", field: "api_key" },
  "Tavily API Key": { service: "tavily", field: "api_key" },
  "Firecrawl API Key": { service: "firecrawl", field: "api_key" },
  "Resend API Key": { service: "resend", field: "api_key" },
};

/**
 * Maps an internal detection label (e.g. "OpenAI API Key") to the vault slot
 * the dialog pre-fills. Unknown labels yield empty strings.
 */
export function suggestCredentialSlot(label: string): CredentialSlot {
  return SLOT_BY_DETECTION_LABEL[label] ?? UNKNOWN_SLOT;
}

export function isStorableSecret(secret: DetectedSecret): boolean {
  return (
    secret.label !== PRIVATE_KEY_LABEL ||
    isCompletePrivateKeyBlock(secret.value)
  );
}

export function isStorableFromInput(
  secret: DetectedSecret,
  composerInput: string,
): boolean {
  return isStorableSecret(secret) && composerInput.includes(secret.value);
}

/**
 * Replaces every occurrence of a stored secret in the draft with a plaintext
 * placeholder naming its vault slot. The placeholder is model-actionable: the
 * assistant discovers stored credentials via `assistant credentials list` and
 * uses them through `credential_ids` on proxied tools.
 */
export function rewriteDraftWithStoredCredential(
  draft: string,
  secretValue: string,
  slot: CredentialSlot,
): string {
  return draft.replaceAll(
    secretValue,
    `[stored securely as ${slot.service}/${slot.field}]`,
  );
}

export interface StoreCredentialDialogProps {
  /** The detected secret being stored; seeds the form when the dialog opens. */
  secret: DetectedSecret | null;
  conversationId: string | null;
  open: boolean;
  onClose: () => void;
  /**
   * Called after the credential is saved and the draft rewrite has been
   * applied to the composer store.
   */
  onStored: (slot: CredentialSlot) => void;
}

export function StoreCredentialDialog({
  secret,
  conversationId,
  open,
  onClose,
  onStored,
}: StoreCredentialDialogProps) {
  const { t } = useTranslation("chat");
  const suggestion = suggestCredentialSlot(secret?.label ?? "");
  // Reactively track the raw composer input: "Store securely" rewrites only
  // `input`, so the dialog may open only while the secret actually lives in it.
  // If the value leaves `input` (edited out, or it originated in a staged
  // quote / path reference and never was in `input`), the modal closes rather
  // than fire a false "Stored securely" toast over a secret it can't remove.
  const composerInput = useComposerStore((s) => s.input);
  const storable =
    secret !== null && isStorableFromInput(secret, composerInput);

  // The conversation this staged secret was detected in. The host mounts the
  // dialog fresh per staged secret (it renders only while a secret is
  // staged), so the first render's conversationId is the source thread.
  const sourceConversationIdRef = useRef(conversationId);

  useLayoutEffect(() => {
    if (conversationId === sourceConversationIdRef.current) {
      return;
    }
    onClose();
  }, [conversationId, onClose]);

  const handleSaved = (meta: { service: string; field: string }) => {
    // Backstop for the close-on-switch layout effect above: never rewrite a
    // draft that is no longer the source thread's, even if a save somehow
    // races a switch before the dialog unmounts.
    if (conversationId !== sourceConversationIdRef.current) {
      return;
    }
    const slot: CredentialSlot = { service: meta.service, field: meta.field };
    const { input, setInput } = useComposerStore.getState();
    if (!secret || !isStorableFromInput(secret, input)) {
      return;
    }
    setInput(rewriteDraftWithStoredCredential(input, secret.value, slot));
    onStored(slot);
  };

  return (
    <AddCredentialModal
      open={open && storable}
      onClose={onClose}
      onSaved={handleSaved}
      successToastMessage={t("storeCredentialDialog.successToast")}
      initialValues={{
        service: suggestion.service,
        field: suggestion.field,
        value: secret?.value ?? "",
      }}
    />
  );
}
