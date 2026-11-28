// Host UI-snapshot proxy types.
//
// The server→client events (`host_ui_snapshot_request` / `_cancel`) and the
// `HostUiSnapshotView` enum are single-sourced from their canonical `api/events`
// wire schema. `HostUiSnapshotResultPayload` is the HTTP body the client POSTs
// to /v1/host-ui-snapshot-result — a route contract, not an event.

import { z } from "zod";

/** Body the desktop client POSTs to /v1/host-ui-snapshot-result. */
export const hostUiSnapshotResultSchema = z.object({
  requestId: z.string(),
  /** Base64 PNG capture of the staged view (device-scale pixels). */
  pngBase64: z.string().optional(),
  widthPx: z.number().optional(),
  heightPx: z.number().optional(),
  isError: z.boolean().optional(),
  errorMessage: z.string().optional(),
});
export type HostUiSnapshotResultPayload = z.infer<
  typeof hostUiSnapshotResultSchema
>;
