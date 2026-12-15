/** A handle's surface over no app, and the calls a test hands it. */

import type { EngineCall } from '@e2e-dev/core/engine';
import { onTestFinished } from 'vitest';
import { resolveOptions } from '../../../src/options.ts';
import { ElectronSurface, type SurfaceSetup } from '../../../src/surface.ts';

/** A surface no app was launched on yet, disposed with the test. */
export function testSurface(setup: Partial<SurfaceSetup> = {}): ElectronSurface {
  const surface = new ElectronSurface(resolveOptions({}), { projectRoot: process.cwd(), app: {}, executable: '/bin/electron', env: {}, ...setup });
  onTestFinished(() => surface.dispose({ signal: new AbortController().signal }));
  return surface;
}

/** A call of `timeoutMs`, naming `screenId` when given. */
export function call(timeoutMs = 1_000, signal = new AbortController().signal, screenId?: string): EngineCall {
  return { signal, timeoutMs, origin: 'test', ...(screenId === undefined ? {} : { screenId }) };
}
