/**
 * Structural validation for image payloads — a byte-layout walk that catches
 * corruption a magic-byte sniff cannot see.
 *
 * A payload whose head still carries a valid signature sniffs as a sendable
 * image while everything behind the head is garbage. Two real instances: a
 * hand-rolled PNG encoder that placed its data chunk eight bytes after IHDR
 * instead of directly following it (the PNG signature was confused with the
 * IHDR chunk size), and a chunked base64 transfer that dropped characters,
 * shifting every subsequent byte by a few bits. Providers answer such
 * payloads by rejecting the entire request ("Invalid image or video input"),
 * costing the whole turn — so the bytes are checked where they are attached,
 * and again when a provider rejection needs to locate the offender.
 *
 * {@link findImageStructureDefect} returns a human-readable description of the
 * first structural defect, or null when the byte layout is plausible.
 * "Plausible" is deliberately framing-level: chunk/segment framing and, for
 * PNG, an actual inflate of the IDAT stream — the one check that catches
 * in-payload bit shifts. Pixels are never decoded; the transport optimizer
 * owns that.
 */

import { inflateSync } from "node:zlib";

function readU32BE(bytes: Uint8Array, pos: number): number {
  return (
    bytes[pos] * 0x1000000 +
    bytes[pos + 1] * 0x10000 +
    bytes[pos + 2] * 0x100 +
    bytes[pos + 3]
  );
}

/** PNG chunk type as 4 ASCII letters, or null when these bytes cannot be one. */
function pngChunkType(bytes: Uint8Array, pos: number): string | null {
  let type = "";
  for (let i = pos; i < pos + 4; i++) {
    const b = bytes[i];
    const isLetter = (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
    if (!isLetter) {
      return null;
    }
    type += String.fromCharCode(b);
  }
  return type;
}

/**
 * Minimum inflated length of a PNG's raw scanline data — one filter byte per
 * scanline plus the packed pixels — or null when the IHDR declares an
 * impossible geometry. The inflated stream may legitimately exceed this
 * (encoder padding), so it is a floor, not an equality.
 */
function pngMinimumRawLength(bytes: Uint8Array): number | null {
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  // Valid color types: grayscale, RGB, palette, gray+alpha, RGBA.
  const channelsByColorType: Record<number, number> = {
    0: 1,
    2: 3,
    3: 1,
    4: 2,
    6: 4,
  };
  const channels = channelsByColorType[colorType];
  if (
    width === 0 ||
    height === 0 ||
    bitDepth === 0 ||
    bitDepth > 16 ||
    !channels
  ) {
    return null;
  }
  const bitsPerPixel = channels * bitDepth;
  const scanlineBytes = Math.ceil((width * bitsPerPixel) / 8);
  return height * (1 + scanlineBytes);
}

function findPngDefect(bytes: Uint8Array): string | null {
  // Signature + IHDR chunk + IEND chunk is the smallest possible PNG.
  if (bytes.length < 8 + 25 + 12) {
    return "file is shorter than a minimal PNG";
  }
  if (readU32BE(bytes, 8) !== 13 || bytes[12] !== 0x49 /* I */) {
    return "first chunk is not a 13-byte IHDR";
  }

  let pos = 8;
  let first = true;
  let seenIdat = false;
  let sawIend = false;
  const idatRanges: Array<[number, number]> = [];

  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) {
      return `truncated chunk header at byte ${pos}`;
    }
    const length = readU32BE(bytes, pos);
    const type = pngChunkType(bytes, pos + 4);
    if (type == null) {
      return `chunk at byte ${pos} has a malformed type — the byte stream is misaligned or corrupt`;
    }
    if (pos + 12 + length > bytes.length) {
      return `${type} chunk at byte ${pos} runs past the end of the file`;
    }
    if (first) {
      if (type !== "IHDR") {
        return `first chunk is ${type}, not IHDR`;
      }
      first = false;
    }
    if (length === 0 && type !== "IEND") {
      return `zero-length ${type} chunk at byte ${pos}`;
    }
    if (type === "IDAT") {
      seenIdat = true;
      idatRanges.push([pos + 8, pos + 8 + length]);
    }
    if (type === "IEND") {
      if (!seenIdat) {
        return "IEND chunk with no IDAT before it";
      }
      if (pos + 12 + length !== bytes.length) {
        return `${bytes.length - (pos + 12 + length)} trailing bytes after IEND`;
      }
      sawIend = true;
      break;
    }
    pos += 12 + length;
  }
  if (!sawIend) {
    return "no IEND chunk (truncated file)";
  }

  const idatBytes = idatRanges.reduce((sum, [s, e]) => sum + (e - s), 0);
  const idat = Buffer.allocUnsafe(idatBytes);
  let offset = 0;
  for (const [s, e] of idatRanges) {
    idat.set(bytes.subarray(s, e), offset);
    offset += e - s;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(idat);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `IDAT stream is not decodable zlib: ${message}`;
  }
  const minimum = pngMinimumRawLength(bytes);
  if (minimum != null && raw.length < minimum) {
    return `IDAT stream inflates to ${raw.length} bytes, fewer than the ${minimum} a ${readU32BE(bytes, 16)}x${readU32BE(bytes, 20)} image needs`;
  }
  return null;
}

/** Standalone JPEG markers that carry no length field. */
function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function findJpegDefect(bytes: Uint8Array): string | null {
  if (bytes.length < 4) {
    return "file is shorter than a minimal JPEG";
  }
  let pos = 2;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      return `expected a marker at byte ${pos}, found 0x${bytes[pos].toString(16)}`;
    }
    // Marker fill bytes (any number of leading 0xff) are legal.
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos++;
    }
    const marker = bytes[pos++];
    if (marker === 0xd9 /* EOI */) {
      return null;
    }
    if (isStandaloneJpegMarker(marker)) {
      continue;
    }
    if (pos + 2 > bytes.length) {
      return "truncated segment header";
    }
    const length = bytes[pos] * 0x100 + bytes[pos + 1];
    if (length < 2) {
      return `segment with length ${length} at byte ${pos}`;
    }
    if (pos + length > bytes.length) {
      return "segment runs past the end of the file";
    }
    if (marker === 0xda /* SOS */) {
      // Entropy-coded data follows; scan for the next marker that is not
      // byte-stuffing (FF 00) or a restart (FF D0-D7).
      pos += length;
      while (pos + 1 < bytes.length) {
        if (bytes[pos] !== 0xff) {
          pos++;
          continue;
        }
        const next = bytes[pos + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          pos += 2;
          continue;
        }
        break;
      }
      if (pos + 1 >= bytes.length) {
        // The scan ran off the end: the entropy data (and the EOI after it)
        // is missing.
        return "no EOI marker (truncated file)";
      }
      continue;
    }
    pos += length;
  }
  return "no EOI marker (truncated file)";
}

function findGifDefect(bytes: Uint8Array): string | null {
  if (bytes.length < 13) {
    return "file is shorter than a minimal GIF";
  }
  if (bytes[bytes.length - 1] !== 0x3b) {
    return "missing GIF trailer byte (truncated file)";
  }
  return null;
}

function findWebpDefect(bytes: Uint8Array): string | null {
  if (bytes.length < 12) {
    return "file is shorter than a minimal WebP";
  }
  const riffSize =
    bytes[4] + bytes[5] * 0x100 + bytes[6] * 0x10000 + bytes[7] * 0x1000000;
  if (riffSize + 8 !== bytes.length) {
    return `RIFF size field says ${riffSize + 8} bytes but the file is ${bytes.length}`;
  }
  return null;
}

/**
 * First structural defect in an image payload, or null when the layout is
 * plausible. The sniffed media type picks the walker; an unrecognized layout
 * for the claimed type reads as corruption, since the caller has already
 * established the claimed type from the same bytes.
 */
export function findImageStructureDefect(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return findPngDefect(bytes);
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return findJpegDefect(bytes);
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return findGifDefect(bytes);
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return findWebpDefect(bytes);
  }
  // Not the head of any format we walk — out of scope here; the sniffer and
  // the format-mismatch recovery path own unrecognized bytes.
  return null;
}
