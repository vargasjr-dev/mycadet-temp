import {
  generateImage as generateImageGemini,
  mapGeminiError,
} from "./gemini-image-service.js";
import {
  generateImageLocal,
  mapLocalImageGenError,
} from "./local-image-service.js";
import type { LocalCredentials } from "./types.js";
import { generateImageOpenAI, mapOpenAIError } from "./openai-image-service.js";
import {
  generateImageOpenRouter,
  mapOpenRouterError,
} from "./openrouter-image-service.js";
import type {
  DirectCredentials,
  ImageGenCredentials,
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageGenProvider,
} from "./types.js";

/**
 * Dispatch image generation to the provider-specific implementation.
 */
export function generateImage(
  provider: ImageGenProvider,
  credentials: ImageGenCredentials,
  request: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  switch (provider) {
    case "openai":
      return generateImageOpenAI(credentials, request);
    case "gemini":
      return generateImageGemini(credentials, request);
    case "openrouter":
      return generateImageOpenRouter(credentials, request);
    case "local":
      return generateImageLocal(credentials as LocalCredentials, request);
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unknown image generation provider: ${_exhaustive}`);
    }
  }
}

/**
 * Dispatch error mapping to the provider-specific implementation.
 */
export function mapImageGenError(
  provider: ImageGenProvider,
  error: unknown,
): string {
  switch (provider) {
    case "openai":
      return mapOpenAIError(error);
    case "gemini":
      return mapGeminiError(error);
    case "openrouter":
      return mapOpenRouterError(error);
    case "local":
      return mapLocalImageGenError(error);
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unknown image generation provider: ${_exhaustive}`);
    }
  }
}

/**
 * Derive the owning provider from an explicit model ID.
 *
 * When a caller (LLM tool invocation, CLI `--model` flag) passes an explicit
 * `model` argument, the request should dispatch to the provider that owns
 * that model — not to the user's configured Settings provider. Without this,
 * asking for `gpt-image-2` while `services["image-generation"].provider` is
 * `gemini` silently falls back to the Gemini default model.
 *
 * Model prefix mapping:
 *   - `gpt-*` or `dall-e-*` → `openai`
 *   - `gemini-*`            → `gemini`
 *   - anything else (or `undefined`) → the provided `fallback`
 */
