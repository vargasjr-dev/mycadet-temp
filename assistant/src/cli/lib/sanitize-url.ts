/**
 * Redact userinfo (`user:pass@`) from a URL before showing it to the user.
 * Falls back to a regex scrub when the value does not parse as a URL.
 */
export function sanitizeUrlForDisplay(rawUrl: unknown): string {
  const value = typeof rawUrl === "string" ? rawUrl : String(rawUrl ?? "");
  if (!value) {
    return "";
  }

  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) {
      return value;
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return value.replace(/\/\/([^/?#\s@]+)@/g, "//[REDACTED]@");
  }
}
