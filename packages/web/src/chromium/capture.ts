/**
 * Screenshot capture over CDP `Page.captureScreenshot`: masks secure fields
 * across all frames in the main world (reaching recorded closed shadow roots),
 * verifies closed shadow roots via `DOMSnapshot.captureSnapshot` across all
 * sessions (including OOPIFs), hides the text caret without mutating inline
 * styles, and fails closed (`POLICY_DENIED` / withheld pixels) when masking
 * cannot be proven.
 */

import { ConfigurationError, TestError, type EngineScreenshotOptions, type ObservationPixels } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, placeMasks, removeMasks, SECURE_FIELD_SELECTOR, type MaskState } from '@e2e-dev/dom';
import { hideCaretInPage, pixelRatio, viewportSize } from './in-page/node-ops.ts';
import type { CdpPage } from './page-target.ts';

const MAX_CAPTURE_PIXELS = 16_384;

const activeCaptures = new WeakMap<CdpPage, Promise<unknown>>();

interface SnapshotDocument {
  readonly nodes: {
    readonly nodeName?: readonly number[];
    readonly attributes?: readonly (readonly number[])[];
    readonly parentIndex?: readonly number[];
    readonly shadowRootType?: { readonly index: readonly number[]; readonly value: readonly number[] };
  };
  readonly layout: { readonly nodeIndex: readonly number[] };
}

/** Counts rendered password inputs inside closed shadow roots across all target sessions (main + OOPIFs). */
async function countClosedShadowPasswords(page: CdpPage): Promise<number | undefined> {
  let count = 0;
  for (const session of page.allSessions()) {
    try {
      const { documents, strings } = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
      for (const rawDoc of documents) {
        const doc = rawDoc as SnapshotDocument;
        const types = doc.nodes.shadowRootType;
        if (types === undefined || types.index.length === 0) continue;
        const closed = new Set(types.index.filter((_, idx) => strings[types.value[idx]!] === 'closed'));
        if (closed.size === 0) continue;
        const rendered = new Set(doc.layout.nodeIndex);
        const names = doc.nodes.nodeName ?? [];
        const parents = doc.nodes.parentIndex ?? [];
        const attrs = doc.nodes.attributes ?? [];
        for (let i = 0; i < names.length; i += 1) {
          if (!rendered.has(i)) continue;
          if ((strings[names[i]!] ?? '') !== 'INPUT') continue;
          const pairs = attrs[i] ?? [];
          let isPassword = false;
          for (let p = 0; p + 1 < pairs.length; p += 2) {
            if ((strings[pairs[p]!] ?? '').toLowerCase() === 'type' && (strings[pairs[p + 1]!] ?? '').toLowerCase() === 'password') {
              isPassword = true;
              break;
            }
          }
          if (!isPassword) continue;
          for (let at = i; at >= 0; at = parents[at] ?? -1) {
            if (closed.has(at)) {
              count += 1;
              break;
            }
          }
        }
      }
    } catch {
      return undefined;
    }
  }
  return count;
}

interface CaptureResult {
  readonly image: Buffer;
  readonly maskedRegionCount: number;
  readonly maskingProven: boolean;
  readonly withheldReason?: string;
  readonly logicalWidth?: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** Captures masked pixels for an observation (CSS-pixel scale). */
export async function captureObservationPixels(
  page: CdpPage,
  fullPage: boolean,
): Promise<{ readonly pixels: ObservationPixels; readonly maskedRegionCount: number; readonly maskingProven: boolean }> {
  const result = await serializedCapture(page, 'css', fullPage ? { fullPage: true } : undefined);
  return {
    pixels: {
      data: new Uint8Array(result.image),
      mediaType: 'image/png',
      ...(result.logicalWidth === undefined ? {} : { logicalWidth: result.logicalWidth }),
      ...(result.scroll === undefined ? {} : { scroll: result.scroll }),
    },
    maskedRegionCount: result.maskedRegionCount,
    maskingProven: result.maskingProven,
  };
}

/** Captures a redacted PNG Blob for `artifacts.screenshot` (device-pixel scale); refuses with `POLICY_DENIED` when masking is not proven. */
export async function captureArtifactScreenshot(page: CdpPage, options: EngineScreenshotOptions): Promise<Blob> {
  const region = options.fullPage === true || options.clip !== undefined ? options : undefined;
  const result = await serializedCapture(page, 'device', region);
  if (!result.maskingProven) {
    throw new ConfigurationError(
      'POLICY_DENIED',
      result.withheldReason ?? 'secure field masking could not be verified, so the screenshot is withheld',
    );
  }
  return new Blob([new Uint8Array(result.image)], { type: 'image/png' });
}

function serializedCapture(
  page: CdpPage,
  scale: 'css' | 'device',
  region: EngineScreenshotOptions | undefined,
): Promise<CaptureResult> {
  const turn = (activeCaptures.get(page) ?? Promise.resolve()).then(() => performMaskedCapture(page, scale, region));
  activeCaptures.set(page, turn.catch(() => undefined));
  return turn;
}

const PLACE_MASKS_SOURCE = placeMasks.toString();
const REMOVE_MASKS_SOURCE = removeMasks.toString();
const CHECK_TRACKING_EXPR = `Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}) in globalThis`;

async function performMaskedCapture(
  page: CdpPage,
  scale: 'css' | 'device',
  region: EngineScreenshotOptions | undefined,
): Promise<CaptureResult> {
  await page.refreshFrames();
  const generationBefore = page.generation;
  const closedBefore = await countClosedShadowPasswords(page);
  const frameIds = page.allFrames().length > 0 ? page.allFrames().map((f) => f.frameId) : [page.mainFrame()];

  const placedByFrame = new Map<string, MaskState>();
  const trackingOkByFrame = new Map<string, boolean>();
  const caretCleanups: (() => Promise<void>)[] = [];
  let placementFailed = false;

  try {
    // Run `placeMasks` in each frame's main world so it reaches closed shadow roots recorded by `READER_INIT_SCRIPTS`.
    await Promise.all(
      frameIds.map(async (fid) => {
        try {
          const [state, tracked] = await Promise.all([
            page.evaluateMainWorld<MaskState>(`(${PLACE_MASKS_SOURCE})(${JSON.stringify(SECURE_FIELD_SELECTOR)})`, fid),
            page.evaluateMainWorld<boolean>(CHECK_TRACKING_EXPR, fid),
          ]);
          placedByFrame.set(fid, state);
          trackingOkByFrame.set(fid, tracked === true);
        } catch {
          placementFailed = true;
        }
        const undo = await adoptHiddenCaret(page, fid);
        if (undo !== undefined) caretCleanups.push(undo);
      }),
    );

    const shot = region === undefined ? await captureViewportPng(page, scale) : await captureRegionPng(page, scale, region);

    const afterByFrame = new Map<string, MaskState>();
    let removalFailed = false;
    await Promise.all(
      frameIds.map(async (fid) => {
        try {
          const state = await page.evaluateMainWorld<MaskState>(`(${REMOVE_MASKS_SOURCE})(${JSON.stringify(SECURE_FIELD_SELECTOR)})`, fid);
          afterByFrame.set(fid, state);
        } catch {
          removalFailed = true;
        }
      }),
    );

    const closedAfter = await countClosedShadowPasswords(page);
    const maskedRegionCount = [...placedByFrame.values()].reduce((sum, s) => sum + s.count, 0);

    let withheldReason: string | undefined;
    if (page.generation !== generationBefore) {
      withheldReason = 'the page navigated while the screenshot was taken, so the screenshot is withheld';
    } else if (closedBefore === undefined || closedAfter === undefined) {
      withheldReason = 'the document snapshot could not be read to verify secure field masking, so the screenshot is withheld';
    } else if (placementFailed || removalFailed || placedByFrame.size !== frameIds.length || afterByFrame.size !== frameIds.length) {
      withheldReason = 'a frame could not be masked during the screenshot, so the screenshot is withheld';
    } else if (closedBefore > 0 || closedAfter > 0) {
      const allTracked = frameIds.every((fid) => trackingOkByFrame.get(fid) === true);
      if (!allTracked || maskedRegionCount < Math.max(closedBefore, closedAfter)) {
        withheldReason = 'a password field inside a closed shadow root could not be masked, so the screenshot is withheld';
      }
    }

    if (withheldReason === undefined) {
      for (const fid of frameIds) {
        const before = placedByFrame.get(fid);
        const after = afterByFrame.get(fid);
        if (before === undefined || !before.placed) {
          withheldReason = 'a mask did not cover its secure field, so the screenshot is withheld';
          break;
        }
        if (after === undefined || !after.placed) {
          withheldReason = 'the masks did not last through the screenshot, so the screenshot is withheld';
          break;
        }
        if (after.count > before.count) {
          withheldReason = 'a secure field appeared while the screenshot was taken, so the screenshot is withheld';
          break;
        }
        if (after.boxes !== before.boxes) {
          withheldReason = 'a secure field moved while the screenshot was taken, so the screenshot is withheld';
          break;
        }
      }
    }

    return {
      ...shot,
      maskedRegionCount,
      maskingProven: withheldReason === undefined,
      ...(withheldReason === undefined ? {} : { withheldReason }),
    };
  } finally {
    await Promise.all([
      ...frameIds.map((fid) =>
        page.evaluateMainWorld(`(${REMOVE_MASKS_SOURCE})(${JSON.stringify(SECURE_FIELD_SELECTOR)})`, fid).catch(() => undefined),
      ),
      ...caretCleanups.map((undo) => undo().catch(() => undefined)),
    ]);
  }
}

async function adoptHiddenCaret(page: CdpPage, frameId: string): Promise<(() => Promise<void>) | undefined> {
  const session = page.sessionForFrame(frameId);
  try {
    const contextId = page.defaultWorld(frameId);
    if (frameId !== page.mainFrame() && session === page.session && contextId === undefined) return undefined;
    const { result } = await session.send('Runtime.evaluate', {
      expression: `(${hideCaretInPage.toString()})()`,
      ...(contextId === undefined ? {} : { contextId }),
    });
    if (result.objectId === undefined) return undefined;
    const undoObjectId = result.objectId;
    return async () => {
      await session
        .send('Runtime.callFunctionOn', {
          objectId: undoObjectId,
          functionDeclaration: 'function () { this(); }',
        })
        .catch(() => undefined);
      await session.send('Runtime.releaseObject', { objectId: undoObjectId }).catch(() => undefined);
    };
  } catch {
    return undefined;
  }
}

async function captureViewportPng(
  page: CdpPage,
  scale: 'css' | 'device',
): Promise<{ readonly image: Buffer; readonly logicalWidth?: number }> {
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  let logicalWidth: number | undefined;
  if (scale === 'css') {
    const [{ cssVisualViewport: scrolled }, size, ratio] = await Promise.all([
      page.session.send('Page.getLayoutMetrics'),
      page.evaluateIsolated(viewportSize, []),
      page.evaluateIsolated(pixelRatio, []),
    ]);
    logicalWidth = size.width;
    if (ratio !== 1) {
      clip = { x: scrolled.pageX, y: scrolled.pageY, width: size.width, height: size.height, scale: 1 / ratio };
    }
  }
  const { data } = await page.captured(() =>
    page.session.send('Page.captureScreenshot', { format: 'png', ...(clip === undefined ? {} : { clip }) }),
  );
  return { image: Buffer.from(data, 'base64'), ...(logicalWidth === undefined ? {} : { logicalWidth }) };
}

async function captureRegionPng(
  page: CdpPage,
  scale: 'css' | 'device',
  region: EngineScreenshotOptions,
): Promise<{ readonly image: Buffer; readonly logicalWidth?: number; readonly scroll?: { readonly x: number; readonly y: number } }> {
  const [{ cssContentSize: content, cssVisualViewport: scrolled }, ratio] = await Promise.all([
    page.session.send('Page.getLayoutMetrics'),
    page.evaluateIsolated(pixelRatio, []),
  ]);
  const whole = { x: 0, y: 0, width: Math.max(1, Math.ceil(content.width)), height: Math.max(1, Math.ceil(content.height)) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = intersectBox(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) {
      throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the ${whole.width}x${whole.height} page`);
    }
    kept = inside;
  }
  const outW = kept.width * (scale === 'css' ? 1 : ratio);
  const outH = kept.height * (scale === 'css' ? 1 : ratio);
  if (Math.max(outW, outH) > MAX_CAPTURE_PIXELS) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `a ${Math.ceil(outW)}x${Math.ceil(outH)} capture exceeds Chromium's ${MAX_CAPTURE_PIXELS}px single-screenshot limit; pass a clip`,
    );
  }
  const zoom = scrolled.zoom ?? 1;
  const clip = {
    x: kept.x * zoom,
    y: kept.y * zoom,
    width: kept.width * zoom,
    height: kept.height * zoom,
    scale: scale === 'css' ? 1 / ratio : 1,
  };
  const { data } = await page.captured(() =>
    page.session.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true }),
  );
  return {
    image: Buffer.from(data, 'base64'),
    logicalWidth: kept.width,
    scroll: { x: scrolled.pageX, y: scrolled.pageY },
  };
}

function intersectBox(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}
