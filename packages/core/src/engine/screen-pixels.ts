/** An engine's screenshot made into the pixels the harness reads coordinates off. */

import { readPngSize } from '../internal/png.ts';
import { EngineError, type ObservationPixels, type ScreenPixels, type ViewportSize } from './surface.ts';

/** A finite positive number, else undefined. */
function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** `numerator / denominator` when both yield a finite positive ratio, else undefined. */
function ratio(numerator: number, denominator: number | undefined): number | undefined {
  const valid = positive(denominator);
  return valid === undefined ? undefined : positive(numerator / valid);
}

/**
 * Reads the image's size off the PNG header and resolves its scale: the
 * engine's own, else the image's width over the logical width it spans (the
 * viewport's unless the engine says otherwise). Bytes without a readable PNG
 * header are an engine fault: no coordinate read off them could be trusted.
 */
export function screenPixels(pixels: ObservationPixels, viewport: ViewportSize): ScreenPixels {
  const size = readPngSize(pixels.data);
  if (size === undefined) {
    throw new EngineError('ENGINE_FAILURE', `the engine's screenshot is not a PNG (${String(pixels.data.byteLength)} bytes)`, { retryable: false });
  }
  const scale = positive(pixels.scale) ?? ratio(size.width, pixels.logicalWidth) ?? ratio(size.width, viewport.width) ?? 1;
  return {
    data: pixels.data,
    mediaType: pixels.mediaType,
    width: size.width,
    height: size.height,
    scale,
    ...(pixels.scroll === undefined ? {} : { scroll: pixels.scroll }),
  };
}
