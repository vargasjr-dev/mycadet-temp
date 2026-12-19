import { useCallback, useEffect, useMemo, useState } from "react";

import { TriangleAlert } from "lucide-react";

import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import {
  configGetOptions,
  configGetQueryKey,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { configPatch, credentialsSetPost } from "@/generated/daemon/sdk.gen";
import { useDraftOverride } from "@/hooks/use-draft-override";
import { useTranslation } from "@/i18n";
import { isNativeDictationSupported } from "@/runtime/native-dictation-partials";
import { detectElectronHostOS } from "@/runtime/platform-detection";
import { getLocalSetting, setLocalSetting } from "@/utils/local-settings";
import { Select } from "@mycadet/design-library/components/select";
import { Input } from "@mycadet/design-library/components/input";
import { toast } from "@mycadet/design-library/components/toast";

import {
  CredentialsGuide,
  type ProviderFormSaveHandle,
  ResetButton,
  SaveButton,
} from "@/components/service-form-controls";
import {
  LS_STT_API_KEY_PREFIX,
  LS_STT_PROVIDER,
} from "@/utils/local-settings-keys";
import {
  MACOS_NATIVE_STT_PROVIDER_ID,
  sttProvidersForHostOS,
} from "@/lib/provider-catalogs";
import { sttLanguageLabelForCode } from "@/lib/stt/language-catalog";
import { SelectTriggerRow } from "@/components/speech/select-trigger-row";
import { SttLanguagePickerModal } from "@/components/speech/stt-language-picker-modal";
import { useSttLanguageSelection } from "@/components/speech/use-stt-language-selection";

const STT_DAEMON_PROVIDER: Record<
  string,
  { provider: string; credentialService?: string }
> = {
  cadet: { provider: "cadet" },
  deepgram: { provider: "deepgram", credentialService: "deepgram" },
  openai: { provider: "openai-whisper", credentialService: "openai" },
  "local-whisper": { provider: "local-whisper" },
};

/**
 * Reverse of `STT_DAEMON_PROVIDER.provider`: maps a `services.stt.provider`
 * daemon id back to the card id used by the dropdown. Only representable
 * daemon providers appear here; ones the static dropdown can't show
 * (e.g. google-gemini/xai) are intentionally absent so we never coerce them.
 */
const CARD_ID_BY_DAEMON_PROVIDER: Record<string, string> = {
  cadet: "cadet",
  deepgram: "deepgram",
  "openai-whisper": "openai",
  "local-whisper": "local-whisper",
};

const DEFAULT_PROVIDER_ID = "deepgram";

export interface SttProviderFormProps {
  assistantId?: string;
  hideSaveButton?: boolean;
  /**
   * Hide the "where do I get a key" guide. Set where the surrounding surface
   * already explains the choice and the extra block is noise.
   */
  hideCredentialsGuide?: boolean;
  /** Publishes this form's save state whenever it changes. Must be stable. */
  onSaveStateChange?: (handle: ProviderFormSaveHandle) => void;
}

export function SttProviderForm({
  assistantId: assistantIdProp,
  hideSaveButton = false,
  hideCredentialsGuide = false,
  onSaveStateChange,
}: SttProviderFormProps = {}) {
  const activeAssistantId = useActiveAssistantId();
  const assistantId = assistantIdProp ?? activeAssistantId;
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const providers = useMemo(
    () =>
      sttProvidersForHostOS(detectElectronHostOS(), {
        displayName: t("sttProviderForm.windowsNativeDisplayName"),
        subtitle: t("sttProviderForm.windowsNativeSubtitle"),
        setupWarning: t("sttProviderForm.windowsNativeSetupWarning"),
      }).filter(
        (provider) =>
          !provider.requiresNativeDictation || isNativeDictationSupported(),
      ),
    [t],
  );
  const defaultProviderId = DEFAULT_PROVIDER_ID;

  const { data: daemonConfig } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 30_000,
  });
  // `services.stt` falls under the ConfigGetResponse index signature
  // (`unknown`), so narrow it explicitly to read the provider.
  const daemonStt = daemonConfig?.services?.stt as
    | { provider?: string; mode?: string }
    | undefined;
  const daemonSttProvider =
    daemonStt?.mode === "managed" ? "cadet" : daemonStt?.provider;

  const serverProvider = useMemo(() => {
    const mapped = daemonSttProvider
      ? CARD_ID_BY_DAEMON_PROVIDER[daemonSttProvider]
      : undefined;
    // Keep the dropdown on a representable value even when the daemon uses one
    // the form can't show, so we never coerce or clobber it.
    if (mapped && providers.some((p) => p.id === mapped)) {
      return mapped;
    }
    const stored = getLocalSetting(LS_STT_PROVIDER, defaultProviderId);
    return providers.some((p) => p.id === stored) ? stored : defaultProviderId;
  }, [daemonSttProvider, providers, defaultProviderId]);
  const daemonHasProvider = !!daemonSttProvider;

  const [draftProvider, setDraftProvider] = useDraftOverride(serverProvider);
  // Spoken-language pick, shown only when the daemon reports the provider it
  // would steer as manually language-selectable. Hot-applies through the
  // hook, independent of this form's Save.
  const {
    available: languageAvailable,
    currentCode: languageCode,
    configuredProviderId: languageProviderId,
    selectLanguage,
    selecting: languageSelecting,
  } = useSttLanguageSelection();
  // The language catalog is ~50 entries, so the control is a trigger row
  // opening the shared search-first picker modal; a pick hot-applies through
  // the hook above, independent of this form's Save.
  const [languagePickerOpen, setLanguagePickerOpen] = useState(false);
  // A language pick hot-applies to the daemon's CONFIGURED provider (the
  // hook's `configuredProviderId`, which its `available` already vets), so
  // the picker binds to that provider and hides while the dropdown holds an
  // unsaved draft of a different one: offering the draft's languages would
  // write a value the still-active provider may ignore (e.g. Multilingual
  // drafted for Cadet while xAI runs, whose resolver drops "multi"). A
  // settled selection with a daemon mapping shows the picker only when that
  // mapping IS the provider the pick steers (the hook's
  // `configuredProviderId`): with no `services.stt` config, a stale
  // cross-assistant localStorage choice can settle the card on a provider
  // (e.g. auto-detecting Whisper) that diverges from the daemon-default
  // provider the pick would write for. A settled selection with no daemon
  // mapping (the client-only native choice, whose recognizer never reads
  // `services.stt.language`) also hides the picker, unless the daemon itself
  // runs a provider the dropdown can't represent (e.g. xai via CLI renders
  // as a placeholder), which is exactly what the picker steers.
  const languagePickerVisible =
    languageAvailable &&
    draftProvider === serverProvider &&
    (STT_DAEMON_PROVIDER[draftProvider]?.provider === languageProviderId ||
      (!!daemonSttProvider && !CARD_ID_BY_DAEMON_PROVIDER[daemonSttProvider]));
  const [apiKeyText, setApiKeyText] = useState("");
  const [providerHasKey, setProviderHasKey] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const stored = getLocalSetting(LS_STT_PROVIDER, defaultProviderId);
    if (
      stored === MACOS_NATIVE_STT_PROVIDER_ID &&
      !providers.some((p) => p.id === stored)
    ) {
      setLocalSetting(LS_STT_PROVIDER, defaultProviderId);
    }
  }, [providers, defaultProviderId]);

  const selectedProvider = useMemo(() => {
    return providers.find((p) => p.id === draftProvider) ?? providers[0]!;
  }, [providers, draftProvider]);
  const requiresApiKey = selectedProvider.apiKeyPlaceholder !== undefined;

  useEffect(() => {
    const storedKey = getLocalSetting(
      LS_STT_API_KEY_PREFIX + draftProvider,
      "",
    );
    setProviderHasKey(storedKey.length > 0);
    setApiKeyText("");
  }, [draftProvider]);

  const hasChanges = useMemo(() => {
    const providerChanged = draftProvider !== serverProvider;
    const hasNewKey = apiKeyText.trim().length > 0;
    return providerChanged || hasNewKey;
  }, [draftProvider, serverProvider, apiKeyText]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    const trimmedKey = apiKeyText.trim();

    // Local settings back the client-side voice path; keep them in sync.
    setLocalSetting(LS_STT_PROVIDER, draftProvider);
    if (trimmedKey.length > 0) {
      setLocalSetting(LS_STT_API_KEY_PREFIX + draftProvider, trimmedKey);
    }

    // Provision the daemon too: the server-side live-voice session reads the
    // credential store (CES) and `services.stt` config, never localStorage.
    // macOS native dictation is client-only and has no daemon mapping.
    const daemon = STT_DAEMON_PROVIDER[draftProvider];

    setSaving(true);
    try {
      if (daemon?.credentialService) {
        // Push the effective key (freshly typed, else the one already stored
        // locally) so re-saving wires CES even when the masked field is left
        // untouched.
        const effectiveKey =
          trimmedKey.length > 0
            ? trimmedKey
            : getLocalSetting(LS_STT_API_KEY_PREFIX + draftProvider, "");
        if (effectiveKey.length > 0) {
          const { response: keyRes } = await credentialsSetPost({
            path: { assistant_id: assistantId },
            body: {
              service: daemon.credentialService,
              field: "api_key",
              value: effectiveKey,
              label: `${selectedProvider.displayName} API Key`,
            },
            throwOnError: false,
          });
          if (!keyRes?.ok) {
            throw new Error(
              `Failed to store API key (HTTP ${keyRes?.status ?? "?"})`,
            );
          }
        }
      }

      const leavingCadet =
        daemonSttProvider === "cadet" && draftProvider !== "cadet";
      const writeProvider =
        (!!daemon &&
          (draftProvider !== serverProvider || !daemonHasProvider)) ||
        leavingCadet;
      if (writeProvider) {
        const providerValue = daemon?.provider ?? DEFAULT_PROVIDER_ID;
        const { response: cfgRes } = await configPatch({
          path: { assistant_id: assistantId },
          body: {
            services: {
              stt: {
                // The provider is always written as a pair with `mode`, which
                // keeps the write valid on every daemon version: older schemas
                // reject provider "cadet" without mode "managed", and a stale
                // `mode: "managed"` from the legacy toggle would win over a
                // BYOK choice unless reset.
                provider: providerValue,
                mode: providerValue === "cadet" ? "managed" : "your-own",
              },
            },
          },
          throwOnError: false,
        });
        if (!cfgRes?.ok) {
          throw new Error(
            `Failed to save configuration (HTTP ${cfgRes?.status ?? "?"})`,
          );
        }
      }

      if (trimmedKey.length > 0) {
        setProviderHasKey(true);
      }
      setApiKeyText("");
      void queryClient.invalidateQueries({
        queryKey: configGetQueryKey({ path: { assistant_id: assistantId } }),
      });
      toast.success(t("sttProviderForm.saveSuccess"));
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : t("sttProviderForm.saveFailed"),
      );
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    assistantId,
    draftProvider,
    apiKeyText,
    selectedProvider,
    serverProvider,
    daemonHasProvider,
    daemonSttProvider,
    queryClient,
    t,
  ]);

  // Publish save state so a parent rendering its own Save (see
  // `hideSaveButton`) can enable it and commit this form.
  useEffect(() => {
    onSaveStateChange?.({ hasChanges, saving, save: handleSave });
  }, [onSaveStateChange, hasChanges, saving, handleSave]);

  const handleReset = useCallback(() => {
    setLocalSetting(LS_STT_API_KEY_PREFIX + draftProvider, "");
    setProviderHasKey(false);
    setApiKeyText("");
  }, [draftProvider]);

  const apiKeyPlaceholder = providerHasKey
    ? t("sttProviderForm.apiKeyPlaceholderReplace")
    : selectedProvider.apiKeyPlaceholder;

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label className="block text-body-small-default text-[var(--content-tertiary)]">
          {t("sttProviderForm.providerLabel")}
        </label>
        <Select
          value={draftProvider}
          onChange={setDraftProvider}
          options={providers.map((p) => ({
            value: p.id,
            label: p.displayName,
          }))}
          aria-label={t("sttProviderForm.providerAriaLabel")}
        />
      </div>

      {languagePickerVisible && (
        <div className="space-y-1">
          <label className="block text-body-small-default text-[var(--content-tertiary)]">
            {t("sttProviderForm.spokenLanguage")}
          </label>
          {/* A trigger row (current value + chevron) opening the shared
              search-first picker: mirrors the Select trigger's field
              styling so the form reads uniformly, but opens a dialog. */}
          <SelectTriggerRow
            aria-label={t("sttProviderForm.spokenLanguage")}
            aria-haspopup="dialog"
            onClick={() => setLanguagePickerOpen(true)}
            value={sttLanguageLabelForCode(languageCode, languageProviderId)}
          />
          <p className="text-body-small-default text-[var(--content-tertiary)]">
            {t("sttProviderForm.spokenLanguageApplies")}
          </p>
          <SttLanguagePickerModal
            open={languagePickerOpen}
            onOpenChange={setLanguagePickerOpen}
            title={t("sttProviderForm.spokenLanguage")}
            currentCode={languageCode}
            configuredProviderId={languageProviderId}
            selectLanguage={selectLanguage}
            selecting={languageSelecting}
          />
        </div>
      )}

      {requiresApiKey && (
        <div className="space-y-1">
          <label className="block text-body-small-default text-[var(--content-tertiary)]">
            {t("sttProviderForm.apiKeyLabel")}
          </label>
          <Input
            type="password"
            value={apiKeyText}
            onChange={(e) => setApiKeyText(e.target.value)}
            placeholder={apiKeyPlaceholder}
            fullWidth
          />
        </div>
      )}

      {selectedProvider.setupWarning && (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-sunken)] p-3 text-body-small-default text-[var(--content-tertiary)]">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--system-mid-strong)]" />
          <span>{selectedProvider.setupWarning}</span>
        </div>
      )}

      {!hideCredentialsGuide && selectedProvider.credentialsGuide && (
        <CredentialsGuide guide={selectedProvider.credentialsGuide} />
      )}

      {draftProvider === "cadet" && (
        <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
          {t("sttProviderForm.cadetTranscription")}
        </p>
      )}

      {(!hideSaveButton || providerHasKey) && (
        <div className="flex items-center gap-2">
          {!hideSaveButton && (
            <SaveButton onClick={handleSave} disabled={!hasChanges || saving} />
          )}
          {providerHasKey && <ResetButton onClick={handleReset} />}
        </div>
      )}
    </div>
  );
}
