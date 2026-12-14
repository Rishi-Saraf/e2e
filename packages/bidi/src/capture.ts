/**
 * Pixels: screenshots of the viewport or the whole page with every password
 * field painted over, in the tab's document and in each of its frames', as
 * `@e2e-dev/electron` paints them (`packages/electron/src/capture.ts`). A
 * capture whose masks did not hold (a navigation under it, a field that
 * appeared or moved) is withheld.
 */

import { ConfigurationError, sleep, TestError, type EngineScreenshotOptions, type EngineSnapshot, type ObservationPixels } from '@e2e-dev/core/engine';
import type { MaskState } from '@e2e-dev/dom';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import type { Budget } from './budget.ts';
import { isGone } from './errors.ts';
import { pageCall, type PageMetrics } from './page-lib.ts';
import type { Tab } from './tab.ts';

/** A capture's pixels, how many logical units wide they span, and how far a whole-page capture is scrolled. */
interface Shot {
  readonly image: Buffer;
  readonly logicalWidth: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** A capture with its masks painted over, or why it is withheld; `masked` says how many regions the masks cover either way. */
type MaskedCapture = { readonly masked: number } & (Shot | { readonly withheld: string; readonly retryable?: boolean });

/** One capture of a tab at a time: the masks are the page's, and a second capture would take the first one's away. */
const captures = new WeakMap<Tab, Promise<unknown>>();

/** Every browsing context of the tab: its own and each frame's, nested ones too. */
async function documentsOf(tab: Tab): Promise<string[]> {
  const { contexts } = await tab.connection.send('browsingContext.getTree', { root: tab.context });
  const found: string[] = [];
  const walk = (info: { readonly context: string; readonly children?: readonly { readonly context: string; readonly children?: unknown }[] | null }): void => {
    found.push(info.context);
    for (const child of info.children ?? []) walk(child as typeof info);
  };
  for (const context of contexts) walk(context);
  return found;
}

function maskedCapture(tab: Tab, region: EngineScreenshotOptions | undefined, stabilize = false): Promise<MaskedCapture> {
  const turn = (captures.get(tab) ?? Promise.resolve()).then(() => captureUnderMasks(tab, region, stabilize));
  captures.set(tab, turn.catch(() => undefined));
  return turn;
}

async function captureUnderMasks(tab: Tab, region: EngineScreenshotOptions | undefined, stabilize: boolean): Promise<MaskedCapture> {
  const documents = await documentsOf(tab);
  let placed: MaskState[] = [];
  // Frames that took no masks: harmless only when they are gone by the time the pixels are taken.
  const unmasked = new Set<string>();
  let shot: Shot;
  let frames: string[] | undefined;
  let after: (MaskState | undefined)[] = [];
  let placing: Promise<MaskState[]> | undefined;
  try {
    if (stabilize) {
      await Promise.all(documents.map((context) => pageCall(tab.connection, context, 'stabilizeCapture').catch(() => undefined)));
    }
    placing = Promise.all(
      documents.map((context) =>
        pageCall(tab.connection, context, 'placeMasks', SECURE_FIELD_SELECTOR).catch(() => {
          unmasked.add(context);
          return { count: 0, boxes: '', placed: context !== tab.context };
        }),
      ),
    );
    const [maskedStates, metrics] = await Promise.all([placing, tab.call('metrics')]);
    placed = maskedStates;
    shot = region === undefined ? await captureViewport(tab, metrics) : await capturePage(tab, region, metrics);
    frames = await documentsOf(tab).catch(() => undefined);
  } finally {
    // Wait for every in-flight placeMasks call to settle so a failed metrics read cannot remove masks before a late frame places one.
    await placing;
    after = await Promise.all(documents.map((context) => pageCall(tab.connection, context, 'removeMasks', SECURE_FIELD_SELECTOR).catch(() => undefined)));
    if (stabilize) {
      await Promise.all(documents.map((context) => pageCall(tab.connection, context, 'restoreCapture').catch(() => undefined)));
    }
  }
  const masked = placed.reduce((sum, state) => sum + state.count, 0);
  if (placed.some((state) => !state.placed)) return { masked, withheld: 'a mask did not cover the password field it was placed over, so the screenshot is withheld' };
  if (frames === undefined) return { masked, withheld: "the tab's frames could not be read after the screenshot, so it is withheld", retryable: true };
  if (frames.some((context) => unmasked.has(context))) return { masked, withheld: 'a frame that could not be masked was still on the page, so the screenshot is withheld', retryable: true };
  const appeared = frames.filter((frame) => !documents.includes(frame));
  if (appeared.length > 0) {
    // A frame that appeared during the capture had no masks: its pixels are safe only when it has no password field.
    const checked = await Promise.all(appeared.map((context) => pageCall(tab.connection, context, 'removeMasks', SECURE_FIELD_SELECTOR).catch(() => undefined)));
    if (checked.some((fields) => fields === undefined || fields.count > 0)) {
      return { masked, withheld: 'a frame appeared while the screenshot was taken, with no mask on it, so the screenshot is withheld', retryable: true };
    }
  }
  for (let index = 0; index < documents.length; index += 1) {
    const before = placed[index]!;
    const now = after[index];
    if (now === undefined) {
      if (before.count > 0) return { masked, withheld: 'a document with a masked password field could not be read after the screenshot, so it is withheld' };
      // A document still on the page that cannot be read may be another one, loaded under the capture with no masks.
      if (frames.includes(documents[index]!)) return { masked, withheld: 'a document on the page could not be read after the screenshot, so it is withheld' };
      continue;
    }
    // Lost masks mean another document was loaded under the capture, whether or not the first one had a password field.
    if (!now.placed) return { masked, withheld: 'the masks did not last through the screenshot (the page loaded another document, or removed them), so the screenshot is withheld' };
    if (now.count > before.count) return { masked, withheld: 'a password field appeared while the screenshot was taken, after its masks were placed, so the screenshot is withheld' };
    if (now.boxes !== before.boxes) return { masked, withheld: 'a password field moved while the screenshot was taken, out from under its mask, so the screenshot is withheld' };
  }
  return { masked, ...shot };
}

async function captureViewport(tab: Tab, metrics: PageMetrics): Promise<Shot> {
  const { data } = await tab.connection.send('browsingContext.captureScreenshot', { context: tab.context, origin: 'viewport', format: { type: 'image/png' } });
  return { image: Buffer.from(data, 'base64'), logicalWidth: metrics.width };
}

/** The whole page, cut to the region's clip. */
async function capturePage(tab: Tab, region: EngineScreenshotOptions, metrics: PageMetrics): Promise<Shot> {
  const whole = { x: 0, y: 0, width: Math.ceil(metrics.pageWidth), height: Math.ceil(metrics.pageHeight) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page (${whole.width}x${whole.height})`);
    kept = inside;
  }
  const { data } = await tab.connection.send('browsingContext.captureScreenshot', {
    context: tab.context,
    origin: 'document',
    format: { type: 'image/png' },
    clip: { type: 'box', x: kept.x, y: kept.y, width: kept.width, height: kept.height },
  });
  return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, scroll: { x: metrics.scrollX, y: metrics.scrollY } };
}

/** The part of `box` inside `bounds`; undefined when none of it is. */
function overlap(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(box.x, bounds.x);
  const y = Math.max(box.y, bounds.y);
  const width = Math.min(box.x + box.width, bounds.x + bounds.width) - x;
  const height = Math.min(box.y + box.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/** Adds the pixels of the viewport, or with `fullPage` of the whole page, to an observation, or leaves them out when they are withheld. */
export async function withPixels(tab: Tab, snapshot: EngineSnapshot, fullPage: boolean, stabilize = false): Promise<EngineSnapshot> {
  const capture = await maskedCapture(tab, fullPage ? { fullPage: true } : undefined, stabilize);
  if ('withheld' in capture) return { ...snapshot, maskedRegionCount: capture.masked };
  const pixels: ObservationPixels = {
    data: new Uint8Array(capture.image),
    mediaType: 'image/png',
    logicalWidth: capture.logicalWidth,
    ...(capture.scroll === undefined ? {} : { scroll: capture.scroll }),
  };
  return { ...snapshot, pixels, maskedRegionCount: capture.masked };
}

/**
 * `artifacts.screenshot`: the viewport, or the whole page the region asks
 * for, with carets hidden, animations paused, and masks painted over, as PNG
 * bytes the harness writes. Retries when a navigation replaces the document
 * mid-capture; refuses with `POLICY_DENIED` when masking cannot be proven.
 */
export async function screenshotPng(tab: Tab, region?: EngineScreenshotOptions, budget?: Budget): Promise<Uint8Array<ArrayBuffer>> {
  const maxAttempts = budget === undefined ? 1 : 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const capture = await maskedCapture(tab, region, true);
      if (!('withheld' in capture)) return new Uint8Array(capture.image);
      if (capture.retryable !== true || attempt + 1 >= maxAttempts || (budget !== undefined && !budget.live())) {
        throw new ConfigurationError('POLICY_DENIED', capture.withheld);
      }
    } catch (cause) {
      if (cause instanceof ConfigurationError || !isGone(cause) || attempt + 1 >= maxAttempts || (budget !== undefined && !budget.live())) {
        throw cause;
      }
    }
    if (budget !== undefined) await sleep(50, budget.call.signal).catch(() => undefined);
  }
  throw new ConfigurationError('POLICY_DENIED', 'the screenshot could not be captured cleanly');
}
