/**
 * A scanned pairing QR's payload → the connect screen's address.
 *
 * `cadet pair` prints two QR flavors: the app connect link
 * (`<scheme>://connect?url=<base>&code=<device code>` — the QR the assistant
 * prints for phones) and the web pairing link (the challenge's verification
 * URI with the device code in the fragment — the QR the cloud's pair-device
 * settings page shows). The first recomposes into the pairing address via
 * the same conversion a scanned-in connect deep link gets
 * ({@link connectAddress}); the second and a bare https address pass
 * through as-is, because the local-mode host parses all three shapes off a
 * submitted address.
 *
 * `null` when the payload is not an assistant address at all — a foreign QR
 * (Wi-Fi, a contact card) leaves the screen to say so rather than submit it.
 */

import { connectAddress } from "@app/utils/pairing-address";

export function pairingAddressFromScan(raw: string): string | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    // The web pairing link (device code in the fragment) and a bare host
    // address are the address itself.
    return value;
  }
  // Custom-scheme connect links: `cadet://connect?url=<base>&code=<device
  // code>` — WHATWG puts `connect` in the host slot for `scheme://host`
  // shapes. A foreign custom scheme (or a connect link with no base) is
  // not an assistant address.
  if (parsed.host !== "connect") {
    return null;
  }
  const base = parsed.searchParams.get("url");
  if (!base) {
    return null;
  }
  return connectAddress(base, parsed.searchParams.get("code"));
}
