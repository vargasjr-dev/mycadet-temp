/**
 * Assistant-handle API wrappers (claim flow + live availability check).
 *
 * Parallel to ``domains/account/profile.ts`` (user handle). The cloud server
 * uses the same error codes on both surfaces so the client can share the
 * ``UsernameErrorCode`` enum and ``USERNAME_ERROR_COPY`` map. We re-export
 * them from this module under handle-specific aliases so consumers can
 * import handle types without reaching into the user-handle module for
 * assistant concerns.
 */

import {
  assistantHandleAvailableRetrieve,
  assistantHandlePartialUpdate,
} from "@/generated/gateway/sdk.gen";
import {
  ApiError,
  assertHasResponse,
  extractErrorMessage,
} from "@/utils/api-errors";
import { parseDrfFieldError } from "./parse-drf-field-error";
import { USERNAME_ERROR_COPY, type UsernameErrorCode } from "./profile";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HandleErrorCode = UsernameErrorCode;

/** Friendly client-side copy keyed by error code (shared with user handle). */
export const HANDLE_ERROR_COPY: Record<HandleErrorCode, string> =
  USERNAME_ERROR_COPY;

/**
 * The platform's Assistant record, proxied through the gateway arm
 * verbatim. The handle is the field this surface edits; the platform's
 * remaining fields ride as passthrough.
 */
export type Assistant = { handle: string } & { [key: string]: unknown };

export interface HandleAvailability {
  available: boolean;
  code: HandleErrorCode | null;
  message: string | null;
}

export type UpdateAssistantHandleResult =
  | { kind: "ok"; data: Assistant }
  | { kind: "taken"; message: string }
  | { kind: "invalid"; code: HandleErrorCode | null; message: string }
  | { kind: "error"; message: string };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_HANDLE_ERROR = "Please choose a different handle.";

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/**
 * Save a new handle for the given assistant. Surfaces 409 (taken) and 400
 * (format invalid) as discriminated values rather than thrown errors so the
 * UI can render inline state.
 */
export async function updateAssistantHandle(
  assistantId: string,
  handle: string,
): Promise<UpdateAssistantHandleResult> {
  const { data, error, response } = await assistantHandlePartialUpdate({
    path: { assistant_id: assistantId },
    body: { handle },
    throwOnError: false,
  });

  if (!response) {
    return {
      kind: "error",
      message:
        extractErrorMessage(error, undefined, "Failed to save handle.") ??
        "Failed to save handle.",
    };
  }

  if (response.ok && data) {
    return { kind: "ok", data };
  }

  if (response.status === 409) {
    const { message } = parseDrfFieldError(
      error,
      "handle",
      HANDLE_ERROR_COPY.taken,
    );
    return { kind: "taken", message };
  }

  if (response.status === 400) {
    const { code, message } = parseDrfFieldError(
      error,
      "handle",
      DEFAULT_HANDLE_ERROR,
    );
    return { kind: "invalid", code: code as HandleErrorCode | null, message };
  }

  return {
    kind: "error",
    message: extractErrorMessage(error, response, "Failed to save handle."),
  };
}

export async function checkAssistantHandleAvailable(
  assistantId: string,
  handle: string,
  signal?: AbortSignal,
): Promise<HandleAvailability> {
  const { data, error, response } = await assistantHandleAvailableRetrieve({
    path: { assistant_id: assistantId },
    query: { handle },
    signal,
    throwOnError: false,
  });

  assertHasResponse(response, error, "Failed to check handle availability.");
  if (!response.ok || !data) {
    throw new ApiError(
      response.status,
      response.status === 429
        ? "Too many checks. Try again in a moment."
        : extractErrorMessage(
            error,
            response,
            "Failed to check handle availability.",
          ),
    );
  }
  return {
    available: data.available,
    code: (data.code ?? null) as HandleErrorCode | null, // server sends string|null; narrow to known codes
    message: data.message ?? null,
  };
}
