/** Screenshot masking: a window capture decoded with @swc/anyfiles-image, cropped to the window, its secure regions painted black, encoded again. */
import { alphaBoundsSync, crop as cropNative, decode, encode, readImageInfo } from '@swc/anyfiles-image';
import type { Rect } from './nodes.ts';

const PNG_INPUT = { formats: ['png'], orientation: 'ignore' } as const;
const PNG_OUTPUT = { format: 'png', filter: 'adaptive' } as const;

/** An 8-bit RGBA image, rows top to bottom. */
export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** How far, in image pixels, the window in a capture may differ from the size its bounds give: points times scale, rounded. */
const SIZE_TOLERANCE = 1;

/** The widest outline macOS draws around a window in a capture, in image pixels on each side. */
const MAX_OUTLINE = 4;

/** How far each mask reaches past its field, in image pixels, so a field off by the tolerance is still covered. */
const MASK_MARGIN = 2;

/** Result of preparing a window screenshot PNG: bytes ready to return, a size mismatch, or a clip outside the window. */
export type WindowPngResult =
  | { readonly kind: 'ok'; readonly data: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'outside' };

function fitsExpected(width: number, height: number, expected: { width: number; height: number }): boolean {
  return Math.abs(width - expected.width) <= SIZE_TOLERANCE && Math.abs(height - expected.height) <= SIZE_TOLERANCE;
}

function clipRect(size: { width: number; height: number }, box: Rect): { x: number; y: number; width: number; height: number } | undefined {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(size.width, Math.ceil(box.x + box.width));
  const y1 = Math.min(size.height, Math.ceil(box.y + box.height));
  return x1 <= x0 || y1 <= y0 ? undefined : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Produces the window's masked (and optionally clipped) PNG bytes. Skips
 * decoding and re-encoding when the raw capture already matches `expected`
 * and has no secure fields to mask, and crops directly on the thread pool
 * when only a clip is needed.
 */
export async function windowPng(
  bytes: Uint8Array<ArrayBuffer>,
  expected: { width: number; height: number },
  rects: readonly Rect[],
  clip?: Rect,
): Promise<WindowPngResult> {
  if (rects.length === 0) {
    const info = await readImageInfo(bytes, { formats: ['png'] });
    if (fitsExpected(info.width, info.height, expected)) {
      if (clip === undefined) return { kind: 'ok', data: bytes };
      const kept = clipRect(info, clip);
      if (kept === undefined) return { kind: 'outside' };
      const png = await cropNative(bytes, kept, { decode: PNG_INPUT, output: PNG_OUTPUT });
      return { kind: 'ok', data: new Uint8Array(png.buffer, png.byteOffset, png.byteLength) };
    }
  }
  const image = await windowImage(bytes, expected, rects);
  if (image === undefined) return { kind: 'mismatch' };
  const kept = clip === undefined ? image : cropTo(image, clip);
  if (kept === undefined) return { kind: 'outside' };
  return { kind: 'ok', data: await encodePng(kept) };
}

/**
 * The window's own pixels out of a window capture, every rectangle (in the
 * window's image pixels) painted opaque black. macOS draws the window's
 * shadow into the capture, unevenly on each side, so the window is found as
 * the box of fully opaque pixels, which the shadow never is, and cropped to.
 * A capture within a pixel of `expected` (the window's size in image
 * pixels) is the window already; any other is cropped to its opaque box,
 * which must then be within a pixel of it, or hold the window inside an
 * outline of even width on either axis (`insideOutline`). An outline's
 * width is not seen side by side, so its crop may sit off by up to half the
 * extra on each axis: every mask then reaches that much further. Undefined
 * otherwise: the rectangles would land somewhere else, and an image whose
 * masking cannot be proven must not leave the engine.
 */
export async function windowImage(bytes: Uint8Array, expected: { width: number; height: number }, rects: readonly Rect[]): Promise<Rgba | undefined> {
  const image = await decodeRgba(bytes);
  let window = image;
  let reachX = MASK_MARGIN;
  let reachY = MASK_MARGIN;
  if (!fitsExpected(image.width, image.height, expected)) {
    const box = opaqueBox(image);
    if (box === undefined) return undefined;
    const inner = fitsExpected(box.width, box.height, expected) ? box : insideOutline(box, expected);
    if (inner === undefined) return undefined;
    reachX += inner.x - box.x;
    reachY += inner.y - box.y;
    window = crop(image, inner);
  }
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x) - reachX);
    const y0 = Math.max(0, Math.floor(rect.y) - reachY);
    const x1 = Math.min(window.width, Math.ceil(rect.x + rect.width) + reachX);
    const y1 = Math.min(window.height, Math.ceil(rect.y + rect.height) + reachY);
    if (x1 <= x0 || y1 <= y0) continue;
    const row = new Uint8Array((x1 - x0) * 4);
    for (let at = 3; at < row.length; at += 4) row[at] = 255;
    for (let y = y0; y < y1; y += 1) window.data.set(row, (y * window.width + x0) * 4);
  }
  return window;
}

/** What a capture holds, for an error that says why it was refused: its size, and the box of its fully opaque pixels. */
export async function describeCapture(bytes: Uint8Array): Promise<string> {
  const image = await decodeRgba(bytes);
  const box = opaqueBox(image);
  return `${image.width}x${image.height}${box === undefined ? ', none of it opaque' : `, its opaque box ${box.width}x${box.height} at (${box.x}, ${box.y})`}`;
}

/** PNG bytes of an image. */
export async function encodePng(image: Rgba): Promise<Uint8Array<ArrayBuffer>> {
  return await encodeRgba(image);
}

/**
 * The window inside the outline macOS can draw around it: equally wide on
 * both sides of an axis, and on one axis or both. A box larger than the
 * window by an even number of pixels on each axis, at most `MAX_OUTLINE` on
 * each side, holds the window at its center. Undefined for a box of any
 * other size; a one-sided outline would put the crop off by its width, so it
 * is not taken.
 */
function insideOutline(box: { x: number; y: number; width: number; height: number }, expected: { width: number; height: number }): { x: number; y: number; width: number; height: number } | undefined {
  const extraWidth = box.width - expected.width;
  const extraHeight = box.height - expected.height;
  const outline = (extra: number): boolean => extra >= 0 && extra % 2 === 0 && extra <= MAX_OUTLINE * 2;
  if (!outline(extraWidth) || !outline(extraHeight)) return undefined;
  return { x: box.x + extraWidth / 2, y: box.y + extraHeight / 2, width: expected.width, height: expected.height };
}

/**
 * The smallest box holding every fully opaque pixel; undefined when there is
 * none. The synchronous form: the scan takes about 0.1 ms on a Retina
 * window, less than the copy of the pixels the asynchronous one makes.
 */
function opaqueBox(image: Rgba): { x: number; y: number; width: number; height: number } | undefined {
  return alphaBoundsSync(image, { minAlpha: 255 }) ?? undefined;
}

/** The part of an image inside `box`, in image pixels, widened to whole pixels; undefined when none of the box is on the image. */
function cropTo(image: Rgba, box: Rect): Rgba | undefined {
  const kept = clipRect(image, box);
  return kept === undefined ? undefined : crop(image, kept);
}

function crop(image: Rgba, box: { x: number; y: number; width: number; height: number }): Rgba {
  const data = new Uint8Array(box.width * box.height * 4);
  for (let row = 0; row < box.height; row += 1) {
    const from = ((box.y + row) * image.width + box.x) * 4;
    data.set(image.data.subarray(from, from + box.width * 4), row * box.width * 4);
  }
  return { width: box.width, height: box.height, data };
}

/**
 * Decodes PNG bytes to 8-bit RGBA, whatever the color type, bit depth, or
 * palette; throws on bytes that are not a PNG. The pixels are the ones the
 * file stores, an EXIF orientation ignored.
 */
async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, PNG_INPUT);
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Encodes an image as PNG bytes, each row adaptively filtered. */
async function encodeRgba(image: Rgba): Promise<Uint8Array<ArrayBuffer>> {
  const png = await encode(image, PNG_OUTPUT);
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
