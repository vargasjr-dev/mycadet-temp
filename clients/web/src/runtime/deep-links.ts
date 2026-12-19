import { isElectron } from "@/runtime/is-electron";

export type DeepLink =
  | { kind: "send"; message: string }
  | { kind: "openThread"; threadId: string }
  /** `<scheme>://connect` pairing hand-off. `code` is the device code the
   *  local-mode host exchanges, and is credential material: never log or
   *  breadcrumb it. `legacy` marks a link that carried an older version's
   *  pairing bundle, whose payload never crosses the bridge. */
  | { kind: "connect"; url?: string; code?: string; legacy?: true }
  | { kind: "unknown"; url: string };

export async function drainPendingDeepLinks(): Promise<DeepLink[]> {
  if (!isElectron()) {
    return [];
  }
  return (await window.cadet?.deepLinks.drain()) ?? [];
}

export function subscribeToDeepLinks(
  callback: (link: DeepLink) => void,
): () => void {
  if (!isElectron()) {
    return () => undefined;
  }
  return window.cadet?.deepLinks.onLink(callback) ?? (() => undefined);
}
