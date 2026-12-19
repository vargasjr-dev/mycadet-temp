import { assistantSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.10.7-dev.202607081242.ce9b576";

/** Whether the active assistant serves `GET /events/tail`. */
export function supportsEventsTail(): boolean {
  return assistantSupports(MIN_VERSION);
}
