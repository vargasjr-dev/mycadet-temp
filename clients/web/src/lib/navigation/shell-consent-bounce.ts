import { hardNavigate } from "@/lib/auth/hard-navigate";

export function isCrossBundleRedirect(to: string): boolean {
  return to.startsWith("/account/");
}

/**
 * Full-page navigation for a cross-bundle resolver redirect. Returns false
 * when the target is in-bundle and the caller should redirect client-side.
 */
export function hardNavigateIfCrossBundle(to: string): boolean {
  if (!isCrossBundleRedirect(to)) {
    return false;
  }
  hardNavigate(to);
  return true;
}
