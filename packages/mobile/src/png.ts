/** Screenshot masking policy: a PNG decoded with @swc/anyfiles-image, its secure regions painted black, encoded again. */
import { decode, encode } from '@swc/anyfiles-image';
import type { Rect } from './support.ts';

/** An 8-bit RGBA image, rows top to bottom. */
interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * Paints each rectangle opaque black, rounding outward and clipping to the
 * image. The rectangles are in logical points on a screen `pointWidth` wide;
 * the image may be at device scale, so they are scaled by its width over
 * that. Without a positive `pointWidth` they are in image pixels.
 */
export async function maskPng(bytes: Uint8Array, rects: readonly Rect[], pointWidth?: number): Promise<Uint8Array> {
  if (rects.length === 0) return bytes;
  const image = await decodeRgba(bytes);
  const scale = pointWidth !== undefined && Number.isFinite(pointWidth) && pointWidth > 0 ? image.width / pointWidth : 1;
  for (const points of rects) {
    const rect = { x: points.x * scale, y: points.y * scale, width: points.width * scale, height: points.height * scale };
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(image.height, Math.ceil(rect.y + rect.height));
    if (x1 <= x0 || y1 <= y0) continue;
    const row = new Uint8Array((x1 - x0) * 4);
    for (let at = 3; at < row.length; at += 4) row[at] = 255;
    for (let y = y0; y < y1; y += 1) image.data.set(row, (y * image.width + x0) * 4);
  }
  return await encodeRgba(image);
}

/**
 * Decodes PNG bytes to 8-bit RGBA, whatever the color type, bit depth, or
 * palette; throws on bytes that are not a PNG. The pixels are the ones the
 * file stores, an EXIF orientation ignored.
 */
async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, { formats: ['png'], orientation: 'ignore' });
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Encodes an image as PNG bytes, each row adaptively filtered. */
async function encodeRgba(image: Rgba): Promise<Uint8Array> {
  const png = await encode(image, { format: 'png', filter: 'adaptive' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
