import {
  PERSONALITY_AXIS_IDS,
  PERSONALITY_SLIDER_DEFAULT,
  PERSONALITY_SLIDERS_PATH,
} from "@mycadet/assistant-api";

import {
  workspaceFileGet,
  workspaceWritePost,
} from "@/generated/daemon/sdk.gen";
import { assertHasResponse } from "@/utils/api-errors";

export type PersonalitySliderValues = Record<string, number>;

export function personalitySlidersQueryKey(assistantId: string) {
  return ["personality-sliders", assistantId] as const;
}

function isSliderValues(value: unknown): value is PersonalitySliderValues {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((v) => typeof v === "number");
}

export function completeSliderValues(
  values: PersonalitySliderValues,
): PersonalitySliderValues {
  return Object.fromEntries(
    Object.values(PERSONALITY_AXIS_IDS).map((axisId) => [
      axisId,
      values[axisId] ?? PERSONALITY_SLIDER_DEFAULT,
    ]),
  );
}

export async function fetchPersonalitySliders(
  assistantId: string,
): Promise<PersonalitySliderValues | null> {
  const { data, error, response } = await workspaceFileGet({
    path: { assistant_id: assistantId },
    query: { path: PERSONALITY_SLIDERS_PATH },
    throwOnError: false,
  });
  assertHasResponse(response, error, "Failed to fetch personality sliders");
  if (response.status === 404) {
    return null;
  }
  if (!response.ok || !data) {
    throw new Error("Failed to fetch personality sliders");
  }
  const parsed: unknown = JSON.parse(data.content);
  if (!isSliderValues(parsed)) {
    throw new Error("Personality sliders sidecar is malformed");
  }
  return parsed;
}

/** Best-effort write; resolves `false` on failure, never throws. */
export async function savePersonalitySliders(
  assistantId: string,
  values: PersonalitySliderValues,
): Promise<boolean> {
  try {
    const { error, response } = await workspaceWritePost({
      path: { assistant_id: assistantId },
      body: {
        path: PERSONALITY_SLIDERS_PATH,
        content: JSON.stringify(values, null, 2),
        encoding: "utf-8",
      },
      throwOnError: false,
    });
    assertHasResponse(response, error, "Failed to save personality sliders");
    return response.ok;
  } catch {
    return false;
  }
}
