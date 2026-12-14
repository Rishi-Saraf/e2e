/**
 * One `toHaveScreenshot` capture: the engine's observation pixels of the
 * viewport or the whole page at one image pixel per CSS pixel, so a
 * screenshot is the same size on every device density, cut to the subject's
 * box or the clip when there is one, the masks painted over.
 */

import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError, isE2EError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, cropImage, cropPngToRgba, decodePng, decodePngResized, paintBoxes, type ImageBox, type ImageSize, type RgbaImage } from '@e2e-dev/core/lib/internal/image';
import { clipOutsideViewport, describeClip, type ScreenshotRegion } from '@e2e-dev/core/lib/internal/screenshot-region';
import type { ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { isNodeVisible } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotTarget } from './screenshot-call.ts';

/** What one call captures. */
export interface CaptureRequest {
  readonly api: string;
  readonly target: ScreenshotTarget;
  readonly masks: readonly LocatorExpression[];
  readonly maskColor: readonly [number, number, number];
}

/** A captured screen image: optional unmodified PNG bytes plus memoized RGBA pixels. */
export interface CapturedImage {
  readonly png?: Uint8Array;
  rgba(): Promise<RgbaImage>;
}

/** One capture, or why there is none yet. */
export type Capture = { readonly image: CapturedImage } | { readonly missing: string };

/** Wraps already-decoded RGBA pixels as a `CapturedImage`. */
function decodedImage(image: RgbaImage): CapturedImage {
  const resolved = Promise.resolve(image);
  return { rgba: () => resolved };
}

/** Wraps unmodified PNG bytes so byte-equal matches and disk writes skip decoding and re-encoding. */
function rawPngImage(png: Uint8Array): CapturedImage {
  let decoded: Promise<RgbaImage> | undefined;
  return { png, rgba: () => (decoded ??= decodePng(png)) };
}

/** What one capture keeps: the viewport or the whole page, cut to a box when there is one. */
interface Cut {
  readonly fullPage: boolean;
  readonly keep: Keep | undefined;
}

/** A box to cut, in the image's CSS pixels, and what a box with nothing in the image comes to. */
interface Keep {
  readonly box: ImageBox;
  outside(size: ImageSize): Capture;
}

/**
 * Captures for one call. A locator's match is scrolled into view once, the
 * first time it is found; a match that is not there yet is a capture still
 * missing, so the call's poll keeps waiting and fails as an assertion. A
 * capture the deadline cut short throws, and the poll judges it as it judges
 * any read it cut off.
 */
export function screenshotCapturer(context: ScreenContext, request: CaptureRequest, reads: ReadWindow): () => Promise<Capture> {
  const state = { scrolled: !context.engine.session.actions.has('scrollIntoView') };
  return () => captureOnce(context, request, reads, state);
}

/** One capture; `state.scrolled` records that a locator's match was scrolled into view. */
async function captureOnce(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, state: { scrolled: boolean }): Promise<Capture> {
  const { engine } = context;
  const { target } = request;
  const cut = target.kind === 'locator' ? await matchCut(context, target.expression, reads, state) : regionCut(request.api, target.region);
  if ('missing' in cut) return cut;
  const observation = await reads.read((timeoutMs) => engine.session.observe(engine.readOperation(timeoutMs), {
    pixels: true,
    comparable: true,
    ...(cut.fullPage ? { fullPage: true } : {}),
  }));
  if (observation.kind === 'semantic' && observation.pixelsWithheld !== undefined) {
    throw new ConfigurationError('POLICY_DENIED', `${request.api} could not prove every secure field on screen was masked, so the screenshot is not kept`);
  }
  const { pixels } = observation;
  if (pixels === undefined) return { missing: 'the engine returned no screenshot' };
  // Masks are read before the decode, which yields: they then describe the screen the capture shows, as near as two reads can.
  const masked: ImageBox[] = [];
  for (const mask of request.masks) {
    for (const node of await engine.readAllNow(mask, reads)) {
      if (isNodeVisible(node) && node.rect !== undefined) masked.push(node.rect);
    }
  }
  const scale = pixels.scale > 0 ? pixels.scale : 1;
  if (scale === 1 && cut.keep === undefined && request.masks.length === 0) {
    return { image: rawPngImage(pixels.data) };
  }
  // How far the page is scrolled on a full page: where the viewport, and every node rect, sits in the image.
  const scroll = pixels.scroll ?? { x: 0, y: 0 };
  let image: RgbaImage;
  let corner = { x: 0, y: 0 };
  if (scale === 1 && cut.keep !== undefined) {
    const kept = clipBox(pixels, cut.keep.box);
    if (kept === undefined) return cut.keep.outside(pixels);
    image = await cropPngToRgba(pixels.data, kept);
    corner = kept;
  } else {
    image = await decodePngResized(
      pixels.data,
      (raw) => ({ width: Math.max(1, Math.round(raw.width / scale)), height: Math.max(1, Math.round(raw.height / scale)) }),
      pixels,
    );
    if (cut.keep !== undefined) {
      const kept = clipBox(image, cut.keep.box);
      if (kept === undefined) return cut.keep.outside(image);
      image = cropImage(image, kept);
      corner = kept;
    }
  }
  if (request.masks.length === 0) return { image: decodedImage(image) };
  const boxes = masked.map((rect) => ({ ...rect, x: rect.x + scroll.x - corner.x, y: rect.y + scroll.y - corner.y }));
  return { image: decodedImage(paintBoxes(image, boxes, request.maskColor)) };
}

/**
 * The cut of a region of the screen. A clip with nothing of the viewport
 * inside it fails at once, since the viewport does not grow while the call
 * waits; one past the end of a page is missing, since the page may still.
 */
function regionCut(api: string, { fullPage, clip }: ScreenshotRegion): Cut {
  if (clip === undefined) return { fullPage, keep: undefined };
  return {
    fullPage,
    keep: {
      box: clip,
      outside: (image) => {
        if (!fullPage) throw clipOutsideViewport(api, clip, image);
        return { missing: `clip ${describeClip(clip)} is outside the ${image.width}x${image.height} page` };
      },
    },
  };
}

/** The cut of a locator's one match, scrolled into view the first time it is found; `missing` while it is not there or not visible. */
async function matchCut(context: ScreenContext, expression: LocatorExpression, reads: ReadWindow, state: { scrolled: boolean }): Promise<Cut | { readonly missing: string }> {
  const { engine } = context;
  const shown = describeExpression(expression);
  let { node } = await engine.tryRead(expression, reads);
  if (node !== null && !state.scrolled) {
    try {
      await engine.performUntil(expression, { kind: 'scrollIntoView' }, reads.deadline);
    } catch (cause) {
      if (!isE2EError(cause) || cause.code !== 'LOCATOR_NOT_FOUND') throw cause;
    }
    state.scrolled = true;
    ({ node } = await engine.tryRead(expression, reads));
  }
  if (node === null) return { missing: `no node matches ${shown}` };
  if (!isNodeVisible(node) || node.rect === undefined) return { missing: `${shown} is not visible` };
  return { fullPage: false, keep: { box: node.rect, outside: () => ({ missing: `${shown} is outside the viewport` }) } };
}
