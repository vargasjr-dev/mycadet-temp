/**
 * The pairing QR scanner, behind the shell's skew contract (the same shape
 * the self-hosted-server bridge calls use): this bundle can ship ahead of
 * the shell that carries the native scanner, and web/desktop have no
 * camera at all — so every call degrades to `unavailable` instead of
 * throwing, and the connect screen hides its camera adornment rather than
 * offering a dead affordance.
 */

import { isNativePlatform } from "@app/runtime/native-platform";

export type PairingQrScan =
  | { kind: "unavailable" }
  | { kind: "cancelled" }
  | { kind: "scanned"; raw: string };

/** Whether the camera adornment should offer scanning at all. */
export async function isPairingQrScanAvailable(): Promise<boolean> {
  if (!isNativePlatform()) {
    return false;
  }
  try {
    const { BarcodeScanner } = await import(
      "@capacitor-mlkit/barcode-scanning"
    );
    return (await BarcodeScanner.isSupported()).supported;
  } catch {
    return false;
  }
}

/**
 * Open the scanner and return the first QR code read. A user cancel (and,
 * deliberately, a refused camera prompt or an older shell — the screen
 * keeps the pasted path) resolves as `cancelled`.
 */
export async function scanPairingQr(): Promise<PairingQrScan> {
  try {
    const { BarcodeScanner, BarcodeFormat } = await import(
      "@capacitor-mlkit/barcode-scanning"
    );
    const { barcodes } = await BarcodeScanner.scan({
      formats: [BarcodeFormat.QrCode],
    });
    for (const barcode of barcodes) {
      if (barcode.rawValue) {
        return { kind: "scanned", raw: barcode.rawValue };
      }
    }
    return { kind: "cancelled" };
  } catch {
    return { kind: "cancelled" };
  }
}
