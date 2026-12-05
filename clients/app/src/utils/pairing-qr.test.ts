/**
 * The pairing QR payload conversion: the two `cadet pair` QR flavors (the
 * app connect link and the web pairing link) become the connect screen's
 * address, and foreign payloads refuse instead of submitting.
 */

import { describe, expect, test } from "bun:test";

import { pairingAddressFromScan } from "@app/utils/pairing-qr";

describe("pairingAddressFromScan", () => {
  test("the app connect link recomposes into the pairing address", () => {
    // The shape `buildAppConnectUrl` emits: base + device code in the query.
    const address = pairingAddressFromScan(
      "cadet://connect?url=https%3A%2F%2Fmy-assistant.ts.net&code=ABC123",
    );
    // The base plus the app shell's pair route, device code in the fragment
    // — an address that also works pasted into another device's browser.
    expect(address).toBe(
      "https://my-assistant.ts.net/account/pair#device_code=ABC123",
    );
  });

  test("a connect link without a code degrades to the bare base", () => {
    expect(
      pairingAddressFromScan(
        "cadet://connect?url=https%3A%2F%2Fmy-assistant.ts.net",
      ),
    ).toBe("https://my-assistant.ts.net");
  });

  test("the web pairing link passes through with its fragment intact", () => {
    const link = "https://my-assistant.ts.net/account/pair#device_code=XYZ";
    expect(pairingAddressFromScan(link)).toBe(link);
  });

  test("a bare https address passes through", () => {
    expect(pairingAddressFromScan("https://my-assistant.ts.net")).toBe(
      "https://my-assistant.ts.net",
    );
  });

  test("foreign payloads refuse", () => {
    expect(pairingAddressFromScan("WIFI:T:WPA;S:net;;")).toBeNull();
    expect(pairingAddressFromScan("cadet://thread/abc")).toBeNull();
    expect(pairingAddressFromScan("cadet://connect?code=ABC123")).toBeNull();
    expect(pairingAddressFromScan("not a url")).toBeNull();
    expect(pairingAddressFromScan("   ")).toBeNull();
  });
});
