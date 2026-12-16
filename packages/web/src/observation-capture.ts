/** One observation transaction: settling, semantic capture, masked pixels, and staged refs. */

import type { Page } from 'playwright-core';
import { callAborted, EngineError, type EngineObserveOptions, type EngineSnapshot, type EngineCall } from '@e2e-dev/core/engine';
import { CaptureScope } from './capture-scope.ts';
import { watchDocuments } from './document-watch.ts';
import { captureDocument, ROOT_NODE_ID, type CaptureDeps } from './observation.ts';
import { capturePixels, capturePixelsOnce } from './observe.ts';
import { RefRegistry, type CapturedObservation, type ListedTarget } from './refs.ts';
import { currentViewport } from './support.ts';

/** Shared node budget across the main document and its frames. */
const MAX_OBSERVED_NODES = 3_000;
/** Settling is best-effort and spends from the observation's total budget. */
const SETTLE_TIMEOUT_MS = 5_000;
/** Leave time for a fresh masked screenshot after semantic capture expires. */
const PIXEL_FALLBACK_RESERVE_MS = 2_000;

export type CaptureSettings = Pick<CaptureDeps, 'testIdAttribute' | 'site' | 'base64Transfer'> & {
  /** Trusted context DPR when a viewport is configured, so full-page `scale: 'device'` never trusts page JS. */
  readonly deviceScaleFactor?: number | undefined;
};

/** Captures under one deadline, retaining no refs from a failed or abandoned document. */
export async function captureObservation(
  page: Page,
  refs: RefRegistry,
  settings: CaptureSettings,
  operation: EngineCall,
  options: EngineObserveOptions | undefined,
): Promise<CapturedObservation> {
  const deadline = Date.now() + operation.timeoutMs;
  let accepting = true;
  const generation = new Map<string, ListedTarget>();
  try {
    const settleDeadline = Math.min(deadline, Date.now() + SETTLE_TIMEOUT_MS);
    await new CaptureScope(settleDeadline, operation.signal).run(() => page.waitForLoadState('domcontentloaded', {
      timeout: Math.max(1, settleDeadline - Date.now()),
    })).catch(() => undefined);
    if (operation.signal.aborted) throw callAborted(operation.signal, 'observe');
    const viewport = await currentViewport(page);
    const capture = {
      fullPage: options?.fullPage === true,
      ...(options?.scale === undefined ? {} : { scale: options.scale }),
      ...(settings.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: settings.deviceScaleFactor }),
    };
    const semanticDeadline = options?.pixelFallback === true
      ? deadline - Math.min(PIXEL_FALLBACK_RESERVE_MS, (deadline - Date.now()) / 4)
      : deadline;
    // Either read can finish first. Retrying the image alone could pair two documents.
    const documents = options?.pixels === true ? watchDocuments(page, 'tree') : undefined;
    const pixelCapture = documents !== undefined
      ? capturePixelsOnce(page, operation, semanticDeadline, capture.fullPage).catch(() => undefined)
      : Promise.resolve(undefined);
    let snapshot: EngineSnapshot;
    try {
      const [captured, pixels] = await Promise.all([
        captureDocument({
          ...settings,
          reserveIds: (count) => refs.reserveIds(count),
          commit: (id, target) => {
            if (accepting && !operation.signal.aborted) generation.set(id, target);
            else target.list.dispose();
          },
        }, page, {
          framePath: [], budget: MAX_OBSERVED_NODES,
          deadline: semanticDeadline, signal: operation.signal,
        }),
        pixelCapture,
      ]).finally(() => documents?.stop());
      snapshot = {
        location: captured.location,
        root: captured.tree,
        viewport: { width: viewport.width, height: viewport.height },
        ...(captured.truncated ? { truncated: true } : {}),
        ...(pixels === undefined || documents?.replaced() ? {} : { pixels: pixels.pixels, maskedRegionCount: pixels.maskedRegionCount }),
      };
    } catch (cause) {
      RefRegistry.dispose(generation);
      generation.clear();
      if (options?.pixelFallback !== true || !(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') throw cause;
      await pixelCapture;
      const fallbackViewport = await currentViewport(page);
      const pixels = await capturePixels(page, {
        ...operation, timeoutMs: deadline - Date.now(),
      }, capture);
      if (!pixels.maskingProven) throw cause;
      snapshot = {
        location: page.url(),
        root: { ref: { id: ROOT_NODE_ID, revision: '' } },
        viewport: { width: fallbackViewport.width, height: fallbackViewport.height },
        truncated: true,
        treeUnavailable: true,
        pixels: pixels.pixels,
        maskedRegionCount: pixels.maskedRegionCount,
      };
    }
    return { snapshot, generation };
  } catch (cause) {
    RefRegistry.dispose(generation);
    generation.clear();
    throw cause;
  } finally {
    accepting = false;
  }
}
