import { optimizeImageForTransport } from "../agent/image-optimize.js";
import { parseImageDimensions } from "../context/image-dimensions.js";

/** The screenshot fields this optimization touches; callers pass their own
 * richer observation shape through unchanged. Kept structural (and local) so
 * this module depends on the observation's contract, not on the CU proxy that
 * produces it — importing the proxy's type closed a cycle. */
interface OptimizableObservation {
  screenshot?: string;
  screenshotWidthPx?: number;
  screenshotHeightPx?: number;
}

/** Keep coordinate metadata aligned with the image sent to the model. */
export async function prepareComputerUseObservation<
  Observation extends OptimizableObservation,
>(observation: Observation): Promise<Observation> {
  if (!observation.screenshot) {
    return observation;
  }
  const image = await optimizeImageForTransport(
    observation.screenshot,
    "image/jpeg",
  );
  const dimensions = parseImageDimensions(image.data, image.mediaType);
  return {
    ...observation,
    screenshot: image.data,
    screenshotWidthPx: dimensions?.width,
    screenshotHeightPx: dimensions?.height,
  };
}
