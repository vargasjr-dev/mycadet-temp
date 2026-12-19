import type { AppsGetResponse } from "@/generated/daemon/types.gen";

export type AppSummary = AppsGetResponse["apps"][number];

export function isReadOnlyApp(origin: string | undefined): boolean {
  return origin != null && origin !== "workspace";
}
