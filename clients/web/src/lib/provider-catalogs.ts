/**
 * Static provider catalog data for TTS, STT, email, and image generation.
 *
 * Each catalog is a readonly array of provider descriptors used by the
 * corresponding settings card to populate dropdowns, display credential
 * guides, and gate feature availability.
 */
import type { ElectronHostOS } from "@mycadet/ipc-contract";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export interface ProviderCredentialsGuide {
  description: string;
  url: string;
  linkLabel: string;
}

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

export interface TTSProvider {
  id: string;
  displayName: string;
  subtitle: string;
  supportsVoiceSelection: boolean;
  /** Absent for keyless providers — local engines need no API key. */
  apiKeyPlaceholder?: string;
  credentialsGuide: ProviderCredentialsGuide;
  /** Setup help shown for keyless providers whose setup is local. */
  setupWarning?: string;
}

export const TTS_PROVIDERS: readonly TTSProvider[] = [
  {
    id: "cadet",
    displayName: "Cadet",
    subtitle:
      "Text-to-speech through your Cadet account — billed to Cadet credits, no separate API key needed.",
    // Deliberately false in the static fallback: this entry stands in for
    // daemons whose live catalog is unavailable or predates cloud voice
    // selection, and those daemons ignore `providers.cadet.model` writes.
    // New daemons advertise true via the live catalog fetch.
    supportsVoiceSelection: false,
    apiKeyPlaceholder: "Connected via your Cadet account",
    credentialsGuide: {
      description:
        "Connect this assistant to your Cadet account; cloud speech uses that connection instead of a provider API key.",
      url: "https://cloud.mycadet.ai/",
      linkLabel: "Open Cadet Cloud",
    },
  },
  {
    id: "elevenlabs",
    displayName: "ElevenLabs",
    subtitle:
      "High-quality voice synthesis for conversations and read-aloud. Requires an ElevenLabs API key.",
    supportsVoiceSelection: true,
    apiKeyPlaceholder: "sk_…",
    credentialsGuide: {
      description:
        "Sign in to ElevenLabs, go to your Profile, and copy your API key.",
      url: "https://elevenlabs.io/app/settings/api-keys",
      linkLabel: "Open ElevenLabs API Keys",
    },
  },
  {
    id: "fish-audio",
    displayName: "Fish Audio",
    subtitle:
      "Natural-sounding voice synthesis with custom voice cloning. Requires a Fish Audio API key and voice reference ID.",
    supportsVoiceSelection: true,
    apiKeyPlaceholder: "Enter your Fish Audio API key",
    credentialsGuide: {
      description:
        "Sign in to Fish Audio, navigate to API Keys in your dashboard, and create a new key.",
      url: "https://fish.audio/app/api-keys/",
      linkLabel: "Open Fish Audio API Keys",
    },
  },
  {
    id: "deepgram",
    displayName: "Deepgram",
    subtitle:
      "Fast, accurate text-to-speech synthesis. Uses the same API key as Deepgram speech-to-text.",
    supportsVoiceSelection: false,
    apiKeyPlaceholder: "Enter your Deepgram API key",
    credentialsGuide: {
      description:
        "Sign in to Deepgram, navigate to your API Keys page, and create or copy an existing key. This is the same key used for speech-to-text.",
      url: "https://console.deepgram.com/",
      linkLabel: "Open Deepgram Console",
    },
  },
  {
    id: "xai",
    displayName: "xAI",
    subtitle:
      "Text-to-speech from xAI with expressive voices (eve, ara, rex, sal, leo). Requires an xAI API key.",
    supportsVoiceSelection: false,
    apiKeyPlaceholder: "Enter your xAI API key",
    credentialsGuide: {
      description:
        "Sign in to the xAI console, navigate to API Keys, and create a new key.",
      url: "https://console.x.ai/",
      linkLabel: "Open xAI Console",
    },
  },
  {
    id: "local-piper",
    displayName: "Local Piper",
    subtitle:
      "Speech synthesis running on this machine via the Piper binary. No API key; audio never leaves your device.",
    supportsVoiceSelection: false,
    credentialsGuide: {
      description:
        "Download the Piper binary for your platform and a voice model (.onnx) from the releases page.",
      url: "https://github.com/rhasspy/piper",
      linkLabel: "Open the Piper repository",
    },
    setupWarning:
      "Install the Piper binary and a voice model, then set services.tts.providers.local-piper (voice or voicePath) in your daemon config. Batch synthesis only — phone-call audio falls back to a cloud provider.",
  },
];

// ---------------------------------------------------------------------------
// STT
// ---------------------------------------------------------------------------

export interface STTProvider {
  id: string;
  displayName: string;
  subtitle: string;
  /**
   * Only offered when the renderer can reach a desktop-native recognizer. See
   * `isNativeDictationSupported()` in `@/runtime/native-dictation-partials`.
   */
  requiresNativeDictation?: boolean;
  /**
   * Prerequisite the user must complete before the provider works. Shown
   * below the provider dropdown in place of a credentials guide.
   */
  setupWarning?: string;
  /** Absent for keyless providers (on-device recognition needs no API key). */
  apiKeyPlaceholder?: string;
  credentialsGuide?: ProviderCredentialsGuide;
}

interface NativeSttProviderCopy {
  displayName: string;
  subtitle: string;
  setupWarning: string;
}

/**
 * Stable id for native desktop recognition. The macOS-prefixed value is kept
 * for persisted settings compatibility. Native recognition never calls
 * `/v1/stt/transcribe`. Duplicated as a literal in
 * `@/domains/chat/voice/stt-api.ts` (`prefersMacosNativeStt`) — cross-domain
 * constants stay duplicated there, like the `LS_STT_*` keys.
 */
export const MACOS_NATIVE_STT_PROVIDER_ID = "macos-native";

export const STT_PROVIDERS: readonly STTProvider[] = [
  {
    id: "cadet",
    displayName: "Cadet",
    subtitle:
      "Transcription through your Cadet account — billed to Cadet credits, no separate API key needed.",
  },
  {
    id: "local-whisper",
    displayName: "Local Whisper",
    subtitle:
      "Whisper running on this machine via whisper.cpp. No API key; audio never leaves your device.",
    setupWarning:
      "Install whisper.cpp and ffmpeg, place a ggml model at /workspace/models/ggml-base.bin, and set services.stt.providers.local-whisper in your daemon config. Batch dictation only — live partials are not supported yet.",
  },
  {
    id: "deepgram",
    displayName: "Deepgram",
    subtitle:
      "Fast, accurate speech-to-text transcription. Uses the same API key as Deepgram text-to-speech.",
    apiKeyPlaceholder: "Enter your Deepgram API key",
    credentialsGuide: {
      description:
        "Sign in to Deepgram, navigate to your API Keys page, and create or copy an existing key. This is the same key used for text-to-speech.",
      url: "https://console.deepgram.com/",
      linkLabel: "Open Deepgram Console",
    },
  },
  {
    id: "openai",
    displayName: "OpenAI",
    subtitle: "OpenAI Whisper transcription. Requires an OpenAI API key.",
    apiKeyPlaceholder: "sk-…",
    credentialsGuide: {
      description:
        "Sign in to the OpenAI platform, navigate to API Keys, and create a new secret key.",
      url: "https://platform.openai.com/api-keys",
      linkLabel: "Open OpenAI API Keys",
    },
  },
  {
    id: MACOS_NATIVE_STT_PROVIDER_ID,
    displayName: "macOS Native Dictation",
    subtitle:
      "Apple's on-device speech recognition, running locally through the macOS helper. Works offline and needs no API key.",
    requiresNativeDictation: true,
    setupWarning:
      "Requires macOS Dictation to be turned on: open System Settings → Keyboard, then enable Dictation. macOS downloads the on-device speech model the first time Dictation is enabled — without it, voice input produces no transcript.",
  },
];

export function sttProvidersForHostOS(
  hostOS: ElectronHostOS | null,
  windowsCopy: NativeSttProviderCopy,
): readonly STTProvider[] {
  if (hostOS !== "windows") {
    return STT_PROVIDERS;
  }
  return STT_PROVIDERS.map((provider) =>
    provider.id === MACOS_NATIVE_STT_PROVIDER_ID
      ? {
          id: MACOS_NATIVE_STT_PROVIDER_ID,
          requiresNativeDictation: true,
          ...windowsCopy,
        }
      : provider,
  );
}

// ---------------------------------------------------------------------------
// Email BYO
// ---------------------------------------------------------------------------

export interface EmailByoProvider {
  id: "mailgun" | "resend";
  displayName: string;
  setupSkill: string;
  docsUrl: string;
}

export const EMAIL_BYO_PROVIDERS: readonly EmailByoProvider[] = [
  {
    id: "mailgun",
    displayName: "Mailgun",
    setupSkill: "mailgun-setup",
    docsUrl: "https://www.mailgun.com/",
  },
  {
    id: "resend",
    displayName: "Resend",
    setupSkill: "resend-setup",
    docsUrl: "https://resend.com/",
  },
];

// ---------------------------------------------------------------------------
// Image generation
// ---------------------------------------------------------------------------

export const AVAILABLE_IMAGE_GEN_MODELS = [
  "gemini-3.1-flash-image-preview",
  "gemini-3-pro-image-preview",
  "gpt-image-2",
] as const;

export const IMAGE_GEN_MODEL_DISPLAY_NAMES: Record<string, string> = {
  "gemini-3.1-flash-image-preview": "Nano Banana 2",
  "gemini-3-pro-image-preview": "Nano Banana Pro",
  "gpt-image-2": "GPT Image 2",
};

/**
 * Image-generation providers offered by the settings card. `cadet` is the
 * managed option (no API key; billed to the Cadet account); `gemini`,
 * `openai`, and `openrouter` use the user's key. OpenRouter has no static
 * model list: its catalog is live.
 */
export const IMAGE_GEN_PROVIDERS = [
  "cadet",
  "gemini",
  "openai",
  "openrouter",
  "local",
] as const;

export const IMAGE_GEN_PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  cadet: "Cadet",
  gemini: "Gemini",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  local: "Local server",
};

export const DEFAULT_OPENROUTER_IMAGE_MODEL =
  "google/gemini-3.1-flash-image-preview";

/**
 * Models selectable under a provider. Cadet spans both backends (the daemon
 * derives the cloud proxy from the model prefix); BYOK providers list only
 * the models their key can serve.
 */
export function imageGenModelsForProvider(provider: string): string[] {
  if (provider === "openrouter" || provider === "local") {
    return [];
  }
  if (provider === "cadet") {
    return [...AVAILABLE_IMAGE_GEN_MODELS];
  }
  return AVAILABLE_IMAGE_GEN_MODELS.filter(
    (m) => providerForImageGenModel(m) === provider,
  );
}

/**
 * Image-generation provider for a model id, by prefix. Mirrors the daemon's
 * `providerForImageModelPrefix` / `providerForModel` (`assistant/src/media/`):
 * `gpt-*` / `dall-e-*` → openai, `gemini-*` → gemini, otherwise gemini.
 */
export function providerForImageGenModel(modelId: string): "openai" | "gemini" {
  if (modelId.startsWith("gpt-") || modelId.startsWith("dall-e-")) {
    return "openai";
  }
  if (modelId.startsWith("gemini-")) {
    return "gemini";
  }
  return "gemini";
}
