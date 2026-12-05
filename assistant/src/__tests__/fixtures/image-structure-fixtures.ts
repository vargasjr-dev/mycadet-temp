/**
 * Byte-exact image fixtures for the structural-validation tests.
 *
 * The builders construct real framing — chunk lengths, CRCs, a real zlib IDAT
 * stream — so a fixture is a genuinely decodable image. Head-only stubs (the
 * signature plus the first bytes of IHDR) exercise the magic-byte sniffer but
 * are, by the same token, structurally corrupt, so anything that flows through
 * the image-read pipeline needs these instead.
 */

import { deflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([length, typed, crc]);
}

function ihdr(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // color type: RGB
  return header;
}

/** Zero-filtered raw scanline data for a WxH RGB image. */
function validRawScanlines(width: number, height: number): Buffer {
  const scanline = 1 + width * 3;
  const raw = Buffer.alloc(scanline * height);
  for (let y = 0; y < height; y++) {
    raw[y * scanline] = 0; // filter: None
  }
  return raw;
}

/**
 * A real WxH RGB PNG: signature, IHDR, IDAT, IEND, all CRCs valid. Defaults to
 * 128x128 — above the provider's minimum-dimension floor, so the image passes
 * every dimension gate and reaches the format logic undisturbed.
 */
export function minimalValidPng(width = 128, height = 128): Buffer {
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    pngChunk("IDAT", deflateSync(validRawScanlines(width, height))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The encoder bug this validation exists for: the first data chunk written
 * eight bytes after IHDR (the signature misread as part of the IHDR chunk's
 * size), leaving a run of zero bytes between the two chunks.
 */
export function pngWithEncoderHole(width = 128, height = 128): Buffer {
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    Buffer.alloc(8),
    pngChunk("IDAT", deflateSync(validRawScanlines(width, height))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Framing intact, but the IDAT payload is cut short, so the zlib stream cannot finish. */
export function pngWithTruncatedIdat(width = 128, height = 128): Buffer {
  const idat = pngChunk("IDAT", deflateSync(validRawScanlines(width, height)));
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    idat.subarray(0, idat.length - 8),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The chunked-transfer corruption shape: every byte of the IDAT payload
 * rotated by four bits, as if the base64 stream lost characters mid-payload.
 * Framing stays consistent — the chunk lengths all line up — but the zlib
 * stream inside is shifted garbage.
 */
export function pngWithShiftedIdatBits(width = 128, height = 128): Buffer {
  const idat = pngChunk("IDAT", deflateSync(validRawScanlines(width, height)));
  const payload = idat.subarray(8, idat.length - 4);
  const shifted = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    const next = i + 1 < payload.length ? payload[i + 1] : 0;
    shifted[i] = ((payload[i] << 4) | (next >>> 4)) & 0xff;
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    idat.subarray(0, 8),
    shifted,
    idat.subarray(idat.length - 4),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Framing and zlib both intact, but the stream inflates to fewer bytes than
 * the IHDR geometry needs — the bit-shift corruption shape, where decoded
 * bytes fall out of alignment with the declared scanlines.
 */
export function pngWithShortIdatStream(width = 128, height = 128): Buffer {
  const raw = Buffer.alloc(8); // far fewer than the scanlines the geometry needs
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A valid PNG with the final IEND chunk cut off. */
export function pngWithoutIend(width = 128, height = 128): Buffer {
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr(width, height)),
    pngChunk("IDAT", deflateSync(validRawScanlines(width, height))),
  ]);
}

/** A valid PNG followed by junk. */
export function pngWithTrailingBytes(): Buffer {
  return Buffer.concat([minimalValidPng(), Buffer.alloc(5)]);
}

/** A framing-complete JPEG: SOI, APP0/JFIF, SOF0 (1x1), SOS, entropy bytes, EOI. */
export function minimalValidJpeg(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([
      0xff,
      0xe0,
      0x00,
      0x10,
      0x4a,
      0x46,
      0x49,
      0x46,
      0x00,
      0x01,
      0x01,
      0x00,
      0x00,
      0x01,
      0x00,
      0x01,
      0x00,
      0x00, // APP0: JFIF
    ]),
    Buffer.from([
      0xff,
      0xc0,
      0x00,
      0x0b,
      0x08,
      0x00,
      0x01,
      0x00,
      0x01,
      0x01,
      0x01,
      0x11,
      0x00, // SOF0: 1x1, one component
    ]),
    Buffer.from([
      0xff,
      0xda,
      0x00,
      0x08,
      0x01,
      0x01,
      0x00,
      0x00,
      0x3f,
      0x00, // SOS
    ]),
    Buffer.from([0x00, 0x00]), // entropy-coded bytes
    Buffer.from([0xff, 0xd9]), // EOI
  ]);
}

/** The same JPEG with the EOI marker cut off. */
export function jpegWithoutEoi(): Buffer {
  return minimalValidJpeg().subarray(0, minimalValidJpeg().length - 2);
}
