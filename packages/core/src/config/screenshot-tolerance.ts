/** The `expect.toHaveScreenshot` config key: the tolerance and scale every call starts from. */

import { ConfigurationError } from '../internal/errors.ts';
import type { ImageTolerance } from '../internal/image.ts';
import { isPlainObject, rejectUnknownKeys } from '../internal/options.ts';
import type { ScreenshotScale } from '../types.ts';
import { describeValue } from './validate.ts';

/** Resolved `expect.toHaveScreenshot` defaults: the tolerance and pixel scale every call starts from. */
export interface ScreenshotDefaults extends ImageTolerance {
  readonly scale: ScreenshotScale;
}

const DEFAULT_SCREENSHOT: ScreenshotDefaults = Object.freeze({
  threshold: 0.2,
  maxDiffPixels: undefined,
  maxDiffPixelRatio: undefined,
  scale: 'css',
});

/** Validates the `expect.toHaveScreenshot` config and resolves its defaults before any test runs. */
export function resolveScreenshotTolerance(value: unknown): ScreenshotDefaults {
  if (value === undefined) return DEFAULT_SCREENSHOT;
  if (!isPlainObject(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `expect.toHaveScreenshot must be an object, got ${describeValue(value)}`);
  }
  rejectUnknownKeys('expect.toHaveScreenshot', value, ['threshold', 'maxDiffPixels', 'maxDiffPixelRatio', 'scale']);
  const maxDiffPixels: unknown = value['maxDiffPixels'];
  if (maxDiffPixels !== undefined && !isPixelCount(maxDiffPixels)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `expect.toHaveScreenshot.maxDiffPixels must be a whole number of pixels, 0 or more, got ${describeValue(maxDiffPixels)}`,
    );
  }
  const scale: unknown = value['scale'];
  if (scale !== undefined && !isScreenshotScale(scale)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `expect.toHaveScreenshot.scale must be "css" or "device", got ${describeValue(scale)}`,
    );
  }
  return {
    threshold: fraction('threshold', value['threshold']) ?? DEFAULT_SCREENSHOT.threshold,
    maxDiffPixels,
    maxDiffPixelRatio: fraction('maxDiffPixelRatio', value['maxDiffPixelRatio']),
    scale: scale ?? DEFAULT_SCREENSHOT.scale,
  };
}

/** Whether `value` is a `ScreenshotScale`: `'css'` or `'device'`. */
export function isScreenshotScale(value: unknown): value is ScreenshotScale {
  return value === 'css' || value === 'device';
}

/** Whether `value` is a `maxDiffPixels`: a whole number of pixels, 0 or more. */
export function isPixelCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Whether `value` is a `threshold` or a `maxDiffPixelRatio`: a number from 0 to 1. */
export function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** A number key from 0 to 1. */
function fraction(key: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (isFraction(value)) return value;
  throw new ConfigurationError('INVALID_CONFIG', `expect.toHaveScreenshot.${key} must be a number from 0 to 1, got ${describeValue(value)}`);
}
