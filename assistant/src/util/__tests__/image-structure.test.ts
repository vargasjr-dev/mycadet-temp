/**
 * Tests for the byte-layout image validator (`findImageStructureDefect`).
 *
 * Every corrupt fixture replicates a corruption shape observed in the wild:
 * the eight-byte encoder hole after IHDR and the truncated-IDAT /
 * short-IDAT-stream shapes are the ones that reached a provider and got the
 * whole request rejected ("Invalid image or video input"), so the validator
 * is held to catching exactly those.
 */

import { describe, expect, test } from "bun:test";

import {
  jpegWithoutEoi,
  minimalValidJpeg,
  minimalValidPng,
  pngWithEncoderHole,
  pngWithoutIend,
  pngWithShiftedIdatBits,
  pngWithShortIdatStream,
  pngWithTrailingBytes,
  pngWithTruncatedIdat,
} from "../../__tests__/fixtures/image-structure-fixtures.js";
import { findImageStructureDefect } from "../image-structure.js";

describe("findImageStructureDefect", () => {
  test("a real PNG walks clean", () => {
    expect(findImageStructureDefect(minimalValidPng())).toBeNull();
  });

  test("a real JPEG walks clean", () => {
    expect(findImageStructureDefect(minimalValidJpeg())).toBeNull();
  });

  test("the eight-byte encoder hole between IHDR and IDAT is caught", () => {
    const defect = findImageStructureDefect(pngWithEncoderHole());
    expect(defect).toContain("malformed type");
  });

  test("a truncated IDAT payload is caught by the chunk walk", () => {
    // The chunk's own bytes are cut, so the walk cannot find the next chunk
    // header — the defect names the truncation.
    const defect = findImageStructureDefect(pngWithTruncatedIdat());
    expect(defect).toBeTruthy();
  });

  test("a bit-shifted IDAT payload fails the zlib check", () => {
    // Framing is fully consistent (chunk lengths line up); only the deflate
    // stream inside is shifted garbage — the shape a damaged base64 transfer
    // produces.
    const defect = findImageStructureDefect(pngWithShiftedIdatBits());
    expect(defect).toContain("IDAT");
  });

  test("an IDAT stream shorter than the declared geometry is caught", () => {
    const defect = findImageStructureDefect(pngWithShortIdatStream());
    expect(defect).toMatch(/IDAT stream inflates to \d+ bytes, fewer than the/);
  });

  test("a missing IEND chunk is caught", () => {
    expect(findImageStructureDefect(pngWithoutIend())).toBe(
      "no IEND chunk (truncated file)",
    );
  });

  test("trailing bytes after IEND are caught", () => {
    const defect = findImageStructureDefect(pngWithTrailingBytes());
    expect(defect).toContain("trailing bytes after IEND");
  });

  test("a JPEG without its EOI marker is caught", () => {
    expect(findImageStructureDefect(jpegWithoutEoi())).toBe(
      "no EOI marker (truncated file)",
    );
  });

  test("bytes outside the walked formats are out of scope", () => {
    // The sniffer and the format-mismatch path own unrecognized heads.
    expect(findImageStructureDefect(Buffer.from("BM"))).toBeNull();
    expect(findImageStructureDefect(Buffer.alloc(0))).toBeNull();
  });
});
