/** Masked pixel capture for an observation. */

import type { Locator, Page } from 'playwright-core';
import type { ObservationPixels, EngineCall, ScreenshotScale } from '@e2e-dev/core/engine';
import { CaptureScope } from './capture-scope.ts';
import { CLOSED_SHADOW_SELECTOR_ENGINE } from './closed-shadow.ts';
import { readableFrames } from './frame-document.ts';
import { readThroughNavigation } from './navigation-reads.ts';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { withHiddenCaret } from './screenshot-caret.ts';

/**
 * Budget for one masked screenshot, still capped by the operation timeout. A
 * heavy page that cannot produce a frame promptly must cost the observation a
 * moment, not the whole step: the caller degrades to tree-only input rather
 * than failing.
 */
const PIXEL_CAPTURE_TIMEOUT_MS = 10_000;

/** Opaque fill covering every masked region. */
const MASK_COLOR = '#000000';

/**
 * Two mask locators per frame Playwright can reach, covering every secure
 * field: one through light DOM and open shadow roots, one through the closed
 * roots the reader also walks. Sweeping every frame rather than only the
 * frames an observation walked makes the masked set a superset of the observed
 * secure set - the direction that is safe. Shared by the observation pixels
 * and the artifact screenshot so both are redacted at the source by the same
 * rule. A frame with no readable document shows nothing to mask, and probing
 * it would wait for its navigation to commit.
 */
export async function secureFieldMasks(page: Page): Promise<Locator[]> {
  return (await readableFrames(page.frames()))
    .flatMap((frame) => [
      frame.locator(SECURE_FIELD_SELECTOR),
      frame.locator(`${CLOSED_SHADOW_SELECTOR_ENGINE}=${SECURE_FIELD_SELECTOR}`),
    ]);
}

/** Screenshot options that apply the secure-field masks; empty when there is no frame to mask. */
export function maskOptions(masks: readonly Locator[]): Partial<{ mask: Locator[]; maskColor: string }> {
  return masks.length === 0 ? {} : { mask: [...masks], maskColor: MASK_COLOR };
}

/** How far the page is scrolled, in CSS pixels. */
function pageScroll(page: Page): Promise<{ x: number; y: number }> {
  return page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
}

/** How far the page is scrolled in CSS pixels, and its device-pixel ratio when the engine has no configured factor (e.g. `viewport: null`). */
function pageGeometry(page: Page): Promise<{ x: number; y: number; dpr: number }> {
  return page.evaluate(() => ({
    x: window.scrollX,
    y: window.scrollY,
    dpr: Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
  }));
}

export interface PixelCapture {
  readonly pixels: ObservationPixels;
  readonly maskedRegionCount: number;
  /** Every secure-field probe completed, independently of semantic capture. */
  readonly maskingProven: boolean;
}

interface PixelCaptureOptions {
  readonly fullPage?: boolean;
  readonly scale?: ScreenshotScale;
  readonly deviceScaleFactor?: number | undefined;
}

/**
 * Captures masked viewport pixels, or with `fullPage` the whole page's, with
 * `scroll` set to how far the page is scrolled.
 *
 * Secure fields are covered before the image leaves the engine and the covered
 * regions are counted, so the runner can prove the image is at least as redacted
 * as the tree (the runner's clearance check requires the masked set to be a
 * superset of the observed secure set, which `secureFieldMasks` guarantees).
 *
 * `scale: 'css'` keeps the image in the CSS pixel space every observed node rect
 * already uses, which is what lets the runner hit-test a point against the same
 * tree.
 */
export async function capturePixels(page: Page, operation: EngineCall, options: PixelCaptureOptions = {}): Promise<PixelCapture> {
  return readThroughNavigation(page, operation, 'screenshot', (deadline) =>
    capturePixelsOnce(page, operation, deadline.endsAt, options), { requireStableFrames: true });
}

/** The caller watches the frame tree for the entire read that will use these pixels. */
export function capturePixelsOnce(
  page: Page,
  operation: EngineCall,
  deadline: number,
  { fullPage = false, scale = 'css', deviceScaleFactor }: PixelCaptureOptions,
): Promise<PixelCapture> {
  const scope = new CaptureScope(deadline, operation.signal);
  return scope.run(async () => {
    const masks = await scope.read(() => secureFieldMasks(page));
    const counts = await scope.read(() => Promise.allSettled(masks.map((mask) => mask.count())));
    // Prefer the engine's configured deviceScaleFactor so page JS cannot spoof mask/crop density.
    const fullPageState = !fullPage
      ? undefined
      : scale === 'device' && deviceScaleFactor === undefined
        ? await scope.read(() => pageGeometry(page))
        : { ...(await scope.read(() => pageScroll(page))), dpr: scale === 'device' ? (deviceScaleFactor ?? 1) : 1 };
    // The adopted stylesheet hides the caret where Playwright's own option would write an inline style a hydrating framework flags.
    const image = await scope.read(() => withHiddenCaret(page, () => page.screenshot({
      type: 'png',
      scale,
      animations: 'disabled',
      caret: 'initial',
      ...(fullPage ? { fullPage: true } : {}),
      timeout: Math.max(1, Math.min(deadline - Date.now(), PIXEL_CAPTURE_TIMEOUT_MS)),
      ...maskOptions(masks),
    })));
    // On the viewport e2e measures the ratio off the image against viewport.width.
    // A whole page has no width measured at the same moment as the capture
    // (Playwright stops animations first), so there the asked-for scale stands.
    return {
      pixels: {
        data: new Uint8Array(image),
        mediaType: 'image/png',
        ...(fullPageState === undefined ? {} : { scale: fullPageState.dpr, scroll: { x: fullPageState.x, y: fullPageState.y } }),
      },
      maskedRegionCount: counts.reduce((total, count) => total + (count.status === 'fulfilled' ? count.value : 0), 0),
      maskingProven: masks.length > 0 && counts.every((count) => count.status === 'fulfilled'),
    };
  });
}
