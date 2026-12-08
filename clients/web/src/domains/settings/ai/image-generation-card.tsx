import { Loader2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { useTranslation } from "@/i18n";
import { captureError } from "@/lib/error-reporting/capture-error";

import { getLocalSetting, setLocalSetting } from "@/utils/local-settings";
import { Select } from "@mycadet/design-library/components/select";
import { Input } from "@mycadet/design-library/components/input";
import { toast } from "@mycadet/design-library/components/toast";

import {
  LS_IMAGE_GEN_MODEL,
  LS_IMAGE_GEN_PROVIDER,
} from "@/utils/local-settings-keys";
import {
  DEFAULT_OPENROUTER_IMAGE_MODEL,
  IMAGE_GEN_PROVIDER_DISPLAY_NAMES,
  IMAGE_GEN_PROVIDERS,
  IMAGE_GEN_MODEL_DISPLAY_NAMES,
  imageGenModelsForProvider,
  providerForImageGenModel,
} from "@/lib/provider-catalogs";

import { ByoServiceCard } from "@/components/byo-service-card";
import { ResetButton, SaveButton } from "@/components/service-form-controls";
import { secretPlaceholder } from "@/domains/settings/ai/secret-placeholder";
import { useProvisionProviderKey } from "@/domains/settings/ai/use-daemon-config";
import {
  credentialPresenceQueryKey,
  useStoredCredentialPresence,
} from "@/domains/settings/ai/use-stored-credential-presence";
import {
  configGetOptions,
  configGetQueryKey,
  configGetSetQueryData,
  useConfigPatchMutation,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { useQuery } from "@tanstack/react-query";
import { useDraftOverride } from "@/hooks/use-draft-override";
import { modelImagegenPut } from "@/generated/daemon/sdk.gen";
import { supportsImageGenCadetProvider } from "@/lib/backwards-compat/use-supports-image-gen-cadet-provider";
import { whenAssistantVersionKnown } from "@/lib/backwards-compat/utils";

const DEFAULT_IMAGE_GEN_MODEL = "gemini-3.1-flash-image-preview";

function apiKeyProvider(provider: string, model: string): string {
  if (provider === "openrouter") {
    return "openrouter";
  }
  return providerForImageGenModel(model);
}

export function ImageGenerationCard() {
  const { t } = useTranslation("settings");
  const assistantId = useActiveAssistantId();
  const queryClient = useQueryClient();

  const { data: daemonConfig } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 30_000,
  });

  const configMutation = useConfigPatchMutation({
    onSuccess: (data) => {
      configGetSetQueryData(
        queryClient,
        { path: { assistant_id: assistantId } },
        data,
      );
    },
  });
  const provisionProviderKey = useProvisionProviderKey();

  const imageGenService = daemonConfig?.services?.["image-generation"] as
    | { provider?: string; mode?: string; model?: string; apiBase?: string }
    | undefined;

  // Server value derived from daemon config, falling back to localStorage.
  // Updates automatically when the cache refreshes.
  const serverProvider = useMemo((): string => {
    if (!daemonConfig) {
      return getLocalSetting(LS_IMAGE_GEN_PROVIDER, "gemini");
    }
    // A config written by the legacy mode toggle marks managed via `mode` —
    // the daemon routes it to Cadet, so the card renders it as Cadet too.
    if (imageGenService?.mode === "managed") {
      return "cadet";
    }
    return (
      imageGenService?.provider ||
      getLocalSetting(LS_IMAGE_GEN_PROVIDER, "gemini")
    );
  }, [daemonConfig, imageGenService?.mode, imageGenService?.provider]);

  const [provider, setDraftProvider] = useDraftOverride(serverProvider);

  const [imageGenModel, setImageGenModel] = useState(() =>
    getLocalSetting(LS_IMAGE_GEN_MODEL, DEFAULT_IMAGE_GEN_MODEL),
  );
  // Separate draft so a partially typed OpenRouter slug is never judged
  // valid or invalid by whether it contains `/`.
  const [openrouterModelDraft, setOpenrouterModelDraft] = useState<
    string | null
  >(null);
  const serverOpenRouterModel =
    serverProvider === "openrouter" &&
    typeof imageGenService?.model === "string"
      ? imageGenService.model
      : undefined;
  const openrouterModelValue =
    openrouterModelDraft ??
    serverOpenRouterModel ??
    getLocalSetting(LS_IMAGE_GEN_MODEL, DEFAULT_OPENROUTER_IMAGE_MODEL);
  // Reconcile the stored model against the provider's list on every render,
  // not just on a provider change — a stale stored model (e.g. gpt-image-2
  // under a Gemini config) must never reach a save or a key provisioning.
  const isOpenRouter = provider === "openrouter";
  const isLocal = provider === "local";
  const serverLocalApiBase =
    serverProvider === "local" && typeof imageGenService?.apiBase === "string"
      ? imageGenService.apiBase
      : undefined;
  const [localApiBaseDraft, setLocalApiBaseDraft] = useState<string | null>(
    null,
  );
  const localApiBaseValue = localApiBaseDraft ?? serverLocalApiBase ?? "";
  const serverLocalModel =
    serverProvider === "local" && typeof imageGenService?.model === "string"
      ? imageGenService.model
      : undefined;
  const [localModelDraft, setLocalModelDraft] = useState<string | null>(null);
  const providerModels = imageGenModelsForProvider(provider);
  const effectiveModel = isOpenRouter
    ? openrouterModelValue.trim() || DEFAULT_OPENROUTER_IMAGE_MODEL
    : isLocal
      ? (localModelDraft ?? serverLocalModel ?? "").trim()
      : providerModels.includes(imageGenModel)
        ? imageGenModel
        : (providerModels[0] ?? DEFAULT_IMAGE_GEN_MODEL);
  const [imageGenApiKey, setImageGenApiKey] = useState("");
  const [saving, setSaving] = useState(false);

  const providerOptions = IMAGE_GEN_PROVIDERS.map((id) => ({
    value: id,
    label: IMAGE_GEN_PROVIDER_DISPLAY_NAMES[id] ?? id,
  }));

  const modelOptions = useMemo(
    () =>
      imageGenModelsForProvider(provider).map((model) => ({
        value: model,
        label: IMAGE_GEN_MODEL_DISPLAY_NAMES[model] ?? model,
      })),
    [provider],
  );

  const requiresApiKey =
    provider === "gemini" || provider === "openai" || provider === "openrouter";

  const { hasStoredCredential: imageGenHasStoredKey } =
    useStoredCredentialPresence({
      assistantId,
      credentialKind: "api_key",
      credentialName: provider,
      enabled: requiresApiKey,
    });

  const handleProviderChange = useCallback(
    (next: string) => {
      setDraftProvider(next);
      if (next === "openrouter" && openrouterModelDraft === null) {
        setOpenrouterModelDraft(
          serverOpenRouterModel ?? DEFAULT_OPENROUTER_IMAGE_MODEL,
        );
      }
    },
    [openrouterModelDraft, serverOpenRouterModel, setDraftProvider],
  );

  const handleSave = useCallback(async () => {
    setSaving(true);
    const trimmed = imageGenApiKey.trim();
    const hasUserKey = requiresApiKey && trimmed.length > 0;
    try {
      // The provider is written as a pair with `mode`: a stale
      // `mode: "managed"` from the legacy toggle would win over a BYOK choice
      // unless reset. Only the `cadet` value is unrepresentable on assistants
      // older than its enum entry. For those a Cadet selection writes the
      // legacy managed mode alone (the read bridge renders that pair as
      // Cadet), while BYOK providers keep their explicit provider write.
      await whenAssistantVersionKnown();
      if (hasUserKey) {
        await provisionProviderKey(
          apiKeyProvider(provider, effectiveModel),
          trimmed,
        );
      }
      const cadetUnsupported =
        provider === "cadet" && !supportsImageGenCadetProvider();
      const imageGenServiceBody: {
        provider?: string;
        mode: "managed" | "your-own";
        apiBase?: string;
      } = cadetUnsupported
        ? { mode: "managed" }
        : {
            provider,
            mode: provider === "cadet" ? "managed" : "your-own",
            ...(isLocal ? { apiBase: localApiBaseValue.trim() } : {}),
          };
      await configMutation
        .mutateAsync({
          path: { assistant_id: assistantId },
          body: { services: { "image-generation": imageGenServiceBody } },
        })
        .catch((error) => {
          toast.error(t("imageGenerationCard.configUpdateFailedToast"));
          captureError(error, { context: "patch_daemon_config" });
          throw error;
        });
      try {
        // A local server names its own loaded checkpoint; an empty field
        // means "whatever the server has" and nothing is sent.
        if (!isLocal || effectiveModel) {
          await modelImagegenPut({
            path: { assistant_id: assistantId },
            body: { modelId: effectiveModel },
            throwOnError: true,
          });
        }
      } catch (error) {
        toast.error(t("imageGenerationCard.modelUpdateFailedToast"));
        captureError(error, { context: "set_image_gen_model" });
        throw error;
      } finally {
        void queryClient.invalidateQueries({
          queryKey: configGetQueryKey({ path: { assistant_id: assistantId } }),
        });
      }
    } catch {
      setSaving(false);
      return;
    }
    setSaving(false);
    try {
      setLocalSetting(LS_IMAGE_GEN_PROVIDER, provider);
      setLocalSetting(LS_IMAGE_GEN_MODEL, effectiveModel);
      if (hasUserKey) {
        // Optimistic update: mark key as stored immediately, then
        // background-refetch confirms server state.
        const presenceKey = credentialPresenceQueryKey(
          assistantId,
          "api_key",
          provider,
        );
        queryClient.setQueryData(presenceKey, true);
        void queryClient.invalidateQueries({ queryKey: presenceKey });
        setImageGenApiKey("");
      }
      toast.success(t("imageGenerationCard.savedToast"));
    } catch (err) {
      captureError(err, { context: "settings-ai-image-gen-persist-local" });
      toast.error(t("imageGenerationCard.localPreferencesFailedToast"));
    }
  }, [
    imageGenApiKey,
    provider,
    requiresApiKey,
    effectiveModel,
    isLocal,
    localApiBaseValue,
    assistantId,
    configMutation,
    provisionProviderKey,
    queryClient,
    t,
  ]);

  const handleReset = useCallback(() => {
    setImageGenApiKey("");
    if (provider === "local") {
      setLocalApiBaseDraft("");
      setLocalModelDraft("");
      return;
    }
    if (provider === "openrouter") {
      setOpenrouterModelDraft(DEFAULT_OPENROUTER_IMAGE_MODEL);
      setLocalSetting(LS_IMAGE_GEN_MODEL, DEFAULT_OPENROUTER_IMAGE_MODEL);
      return;
    }
    setImageGenModel(DEFAULT_IMAGE_GEN_MODEL);
    setLocalSetting(LS_IMAGE_GEN_MODEL, DEFAULT_IMAGE_GEN_MODEL);
  }, [provider]);

  const apiKeyPlaceholder =
    provider === "openai"
      ? t("imageGenerationCard.openaiApiKeyPlaceholder")
      : provider === "openrouter"
        ? t("imageGenerationCard.openrouterApiKeyPlaceholder")
        : t("imageGenerationCard.geminiApiKeyPlaceholder");

  return (
    <ByoServiceCard
      title={t("imageGenerationCard.title")}
      subtitle={t("imageGenerationCard.subtitle")}
    >
      <div className="space-y-4">
        <div className="space-y-1">
          <label className="block text-body-small-default text-[var(--content-tertiary)]">
            {t("imageGenerationCard.providerLabel")}
          </label>
          <Select
            aria-label={t("imageGenerationCard.providerAriaLabel")}
            value={provider}
            onChange={handleProviderChange}
            options={providerOptions}
          />
        </div>

        {provider === "cadet" && (
          <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
            {t("imageGenerationCard.cadetNote")}
          </p>
        )}

        {isLocal && (
          <p className="text-body-medium-lighter text-[var(--content-tertiary)]">
            {t("imageGenerationCard.localNote")}
          </p>
        )}

        {isLocal && (
          <Input
            label={t("imageGenerationCard.localServerUrlLabel")}
            value={localApiBaseValue}
            onChange={(e) => setLocalApiBaseDraft(e.target.value)}
            placeholder={t("imageGenerationCard.localServerUrlPlaceholder")}
            fullWidth
          />
        )}

        {requiresApiKey && (
          <Input
            label={t("imageGenerationCard.apiKeyLabel")}
            type="password"
            value={imageGenApiKey}
            onChange={(e) => setImageGenApiKey(e.target.value)}
            placeholder={secretPlaceholder(
              apiKeyPlaceholder,
              imageGenHasStoredKey,
            )}
            fullWidth
          />
        )}

        <div className="space-y-1">
          <label className="block text-body-small-default text-[var(--content-tertiary)]">
            {t("imageGenerationCard.activeModelLabel")}
          </label>
          {isOpenRouter || isLocal ? (
            <Input
              aria-label={t("imageGenerationCard.modelAriaLabel")}
              value={
                isOpenRouter
                  ? openrouterModelValue
                  : (localModelDraft ?? serverLocalModel ?? "")
              }
              onChange={(e) =>
                isOpenRouter
                  ? setOpenrouterModelDraft(e.target.value)
                  : setLocalModelDraft(e.target.value)
              }
              placeholder={
                isOpenRouter
                  ? t("imageGenerationCard.openrouterModelPlaceholder")
                  : t("imageGenerationCard.localModelPlaceholder")
              }
              fullWidth
            />
          ) : (
            <Select
              aria-label={t("imageGenerationCard.modelAriaLabel")}
              value={effectiveModel}
              onChange={setImageGenModel}
              options={modelOptions}
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          <SaveButton onClick={handleSave} disabled={saving} />
          {saving && (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--content-disabled)]" />
          )}
          {requiresApiKey && <ResetButton onClick={handleReset} />}
        </div>
      </div>
    </ByoServiceCard>
  );
}
