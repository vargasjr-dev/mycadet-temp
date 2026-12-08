import { z } from "zod";

import type {
  GeneratedImage,
  ImageGenCredentials,
  ImageGenerationRequest,
  ImageGenerationResult,
  LocalCredentials,
} from "./types.js";

/**
 * The local image-generation backend: an HTTP client for an
 * A1111-compatible server (Stable Diffusion WebUI, Forge, or SD.Next started
 * with `--api`) on the user's own machine.
 *
 * One POST per generation (`/sdapi/v1/txt2img`, or `/sdapi/v1/img2img` for
 * edits) returns base64 images synchronously — no key, no cloud, no managed
 * routing. This is what a fully-local install points the image-generation
 * service at; without it the slot could never be configured.
 */

const DEFAULT_WIDTH = 512;
const DEFAULT_HEIGHT = 512;
const DEFAULT_STEPS = 20;
const DEFAULT_CFG_SCALE = 7;
const DEFAULT_DENOISING_STRENGTH = 0.75;
const DEFAULT_SAMPLER = "Euler a";

/** The one field this backend reads off the wire. */
const ImageListResponse = z.object({
  images: z.array(z.string()).optional(),
});

/** Strip a data-URL prefix a server may or may not include. */
function normalizeBase64(raw: string): string {
  const marker = "base64,";
  const at = raw.indexOf(marker);
  return at === -1 ? raw : raw.slice(at + marker.length);
}

/**
 * A local-server failure carrying what the UI should say about it. The
 * baseUrl rides along because "connection refused" means nothing without it.
 */
export class LocalImageError extends Error {
  readonly status?: number;
  readonly statusText?: string;
  readonly baseUrl?: string;

  constructor(
    message: string,
    opts: {
      status?: number;
      statusText?: string;
      baseUrl?: string;
    } = {},
  ) {
    super(message);
    this.name = "LocalImageError";
    this.status = opts.status;
    this.statusText = opts.statusText;
    this.baseUrl = opts.baseUrl;
  }
}

/** Point the server at the requested checkpoint. Best-effort: the server's
 * currently-loaded model is used whenever this fails (e.g. an unknown
 * checkpoint id), so a stale `model` can never fail a generation. */
async function setModelCheckpoint(
  credentials: LocalCredentials,
  model: string,
): Promise<void> {
  try {
    await fetch(`${credentials.baseUrl}/sdapi/v1/options`, {
      method: "POST",
      headers: buildHeaders(credentials),
      body: JSON.stringify({ sd_model_checkpoint: model }),
    });
  } catch {
    // Tolerated by design — see docblock.
  }
}

function buildHeaders(credentials: LocalCredentials): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  // A1111's optional `--api-auth user:pass` is HTTP Basic.
  if (credentials.apiKey?.trim()) {
    headers.Authorization = `Basic ${btoa(credentials.apiKey.trim())}`;
  }
  return headers;
}

export async function generateImageLocal(
  credentials: ImageGenCredentials,
  request: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  if (credentials.type !== "local") {
    throw new LocalImageError(
      "Non-local credentials cannot serve the local image server.",
    );
  }
  if (request.mode === "edit" && !request.sourceImages?.length) {
    throw new LocalImageError("Edit mode requires a source image.");
  }

  const baseUrl = credentials.baseUrl.replace(/\/+$/, "");
  if (request.model?.trim()) {
    await setModelCheckpoint(credentials, request.model.trim());
  }

  const body =
    request.mode === "edit"
      ? {
          prompt: request.prompt,
          init_images: [normalizeBase64(request.sourceImages![0]!.dataBase64)],
          denoising_strength: DEFAULT_DENOISING_STRENGTH,
          batch_size: Math.max(1, Math.min(request.variants ?? 1, 4)),
        }
      : {
          prompt: request.prompt,
          batch_size: Math.max(1, Math.min(request.variants ?? 1, 4)),
        };

  let response: Response;
  try {
    response = await fetch(
      `${baseUrl}/sdapi/v1/${request.mode === "edit" ? "img2img" : "txt2img"}`,
      {
        method: "POST",
        headers: buildHeaders(credentials),
        body: JSON.stringify({
          ...body,
          negative_prompt: "",
          steps: DEFAULT_STEPS,
          cfg_scale: DEFAULT_CFG_SCALE,
          width: DEFAULT_WIDTH,
          height: DEFAULT_HEIGHT,
          seed: -1,
          sampler_name: DEFAULT_SAMPLER,
        }),
        signal: request.signal,
      },
    );
  } catch (err) {
    if (request.signal?.aborted) {
      throw err;
    }
    throw new LocalImageError(
      `Could not reach the local image server at ${baseUrl} — is it running? (e.g. Stable Diffusion WebUI started with --api)`,
      { baseUrl, statusText: err instanceof Error ? err.message : undefined },
    );
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new LocalImageError(
      `The local image server returned ${response.status}${detail ? `: ${detail}` : ""}`,
      { status: response.status, statusText: response.statusText, baseUrl },
    );
  }

  const data = ImageListResponse.safeParse(await response.json());
  const rawImages = data.success ? (data.data.images ?? []) : [];
  const images: GeneratedImage[] = rawImages
    .filter((raw): raw is string => typeof raw === "string" && raw.length > 0)
    .map((raw) => ({
      mimeType: "image/png",
      dataBase64: normalizeBase64(raw),
    }));

  if (!images.length) {
    throw new LocalImageError("The local image server returned no images.", {
      baseUrl,
    });
  }

  return {
    images,
    resolvedModel: request.model?.trim() || "server default",
  };
}

/** Map a local-server failure to what the caller should surface. */
export function mapLocalImageGenError(error: unknown): string {
  if (error instanceof LocalImageError) {
    return error.message;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return "Image generation was cancelled.";
  }
  return error instanceof Error ? error.message : String(error);
}
