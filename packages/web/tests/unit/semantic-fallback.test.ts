import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Browser, JSHandle, Page } from 'playwright-core';
import { EngineError, TestError, type EngineCall } from '@e2e-dev/core/engine';
import { ElementList } from '../../src/element-list.ts';
import { captureDocument, ROOT_NODE_ID } from '../../src/observation.ts';
import { BrowserConnection } from '../../src/browser-connection.ts';
import { call, openHandle, startWorker, type AnyWorker, playwrightOf } from '../helpers/harness.ts';

vi.mock('../../src/observation.ts', async (original) => ({
  ...await original<typeof import('../../src/observation.ts')>(),
  captureDocument: vi.fn(),
}));

const TIMEOUT = new EngineError('OPERATION_TIMEOUT', 'semantic reader timed out', { retryable: false });
const workers = new Set<AnyWorker>();
const operation = (signal = new AbortController().signal): EngineCall => call({ signal, timeoutMs: 1_000, origin: 'agent' });

/** Opens an actual handle whose independent mask probes can fail without a semantic reader. */
async function setup(deviceScaleFactor = 1) {
  const masks = [
    { count: vi.fn(async () => 1) },
    { count: vi.fn(async () => 0) },
  ];
  const screenshot = vi.fn(async (_options: unknown) => Buffer.from([1, 2, 3]));
  const main = {
    url: () => 'https://app.test/current',
    parentFrame: () => null,
    locator: (selector: string) => selector.startsWith('e2e-closed') ? masks[1] : masks[0],
    evaluateHandle: async () => ({ evaluate: async () => undefined, dispose: async () => undefined }),
  };
  const child = { ...main, name: () => 'child', parentFrame: () => main };
  const frames: (typeof main | typeof child)[] = [main];
  const events = new EventEmitter();
  const page = Object.assign(events, {
    isClosed: () => false,
    waitForLoadState: async () => undefined,
    evaluate: async () => ({ x: 0, y: 12 }),
    viewportSize: () => ({ width: 100, height: 80 }),
    url: main.url,
    mainFrame: () => main,
    frames: () => [...frames],
    screenshot,
  }) as unknown as Page;
  const browser = {
    isConnected: () => true,
    newContext: async () => ({
      newPage: async () => page,
      addInitScript: async () => undefined,
      pages: () => [],
      setDefaultTimeout: () => undefined,
      on: () => undefined,
      close: async () => undefined,
    }),
  } as unknown as Browser;
  vi.spyOn(BrowserConnection.prototype, 'acquire').mockResolvedValue(browser);
  const { worker } = await startWorker({ browser: 'firefox', deviceScaleFactor });
  workers.add(worker);
  const { handle: surface } = await openHandle(worker);
  await playwrightOf(surface).ensurePage();
  vi.mocked(captureDocument).mockRejectedValue(TIMEOUT);
  /** A reload keeps the same frame and URL, so only the navigation event reveals it. */
  function changeFrameDuringScreenshot(event: 'frameattached' | 'framenavigated'): void {
    if (event === 'framenavigated') frames.push(child);
    screenshot.mockImplementationOnce(async () => {
      if (event === 'frameattached') frames.push(child);
      events.emit(event, child);
      return Buffer.from([99]);
    });
  }
  return { surface, masks, screenshot, changeFrameDuringScreenshot };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([...workers].map((worker) => worker.dispose({ signal: AbortSignal.timeout(1_000) })));
  workers.clear();
  vi.restoreAllMocks();
});

describe.each(['frameattached', 'framenavigated'] as const)('screenshot masking during %s', (event) => {
  it('discards the raced observation and counts masks again', async () => {
    const { surface, screenshot, changeFrameDuringScreenshot } = await setup();
    changeFrameDuringScreenshot(event);
    const result = await surface.observe({ pixelFallback: true }, operation());
    expect(result.pixels?.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(result.maskedRegionCount).toBe(2);
    expect(screenshot).toHaveBeenCalledTimes(2);
  });

  it('discards the raced artifact and masks both frames on retry', async () => {
    const { surface, screenshot, changeFrameDuringScreenshot } = await setup();
    changeFrameDuringScreenshot(event);
    const result = await surface.artifacts.screenshot({}, operation());
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(screenshot).toHaveBeenCalledTimes(2);
    expect(screenshot.mock.calls[1]?.[0]).toHaveProperty('mask.length', 4);
  });
});

describe('semantic capture fallback', () => {
  it('keeps the configured device scale when retrying a full-page screenshot', async () => {
    const { surface, screenshot, changeFrameDuringScreenshot } = await setup(2);
    changeFrameDuringScreenshot('frameattached');
    const result = await surface.observe({ pixelFallback: true, fullPage: true, scale: 'device' }, operation());
    expect(result.pixels).toMatchObject({ scale: 2, scroll: { x: 0, y: 12 } });
    expect(screenshot.mock.calls[1]?.[0]).toMatchObject({ fullPage: true, scale: 'device' });
  });

  it('takes fresh masked pixels after a timeout, retires old refs, and reports unavailable semantics', async () => {
    const { surface, screenshot } = await setup();
    const dispose = vi.fn(async () => undefined);
    vi.mocked(captureDocument).mockImplementationOnce(async (deps) => {
      deps.commit('old', { kind: 'listed', list: new ElementList({ dispose } as unknown as JSHandle), index: 0 });
      return { tree: { ref: { id: ROOT_NODE_ID, revision: '' } }, truncated: false, nodeCount: 1, location: 'https://app.test/current' };
    });
    await surface.observe({}, operation());
    const result = await surface.observe({ pixels: true, pixelFallback: true }, operation());
    expect(result.treeUnavailable).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.root).toEqual({ ref: { id: ROOT_NODE_ID, revision: '' } });
    expect(result.pixels?.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(screenshot).toHaveBeenCalledTimes(2);
    expect(screenshot.mock.calls[1]?.[0]).toMatchObject({ maskColor: '#000000', mask: expect.any(Array) });
    expect(dispose).toHaveBeenCalledOnce();
    await expect(surface.perform({ id: 'old', revision: 'r1' }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('recovers the initial tree-only capture when the caller permits pixels', async () => {
    const { surface, screenshot } = await setup();
    expect((await surface.observe({ pixelFallback: true }, operation())).treeUnavailable).toBe(true);
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('fails closed when a mask probe cannot prove coverage', async () => {
    const { surface, masks } = await setup();
    masks[0]!.count.mockRejectedValue(new Error('frame detached'));
    await expect(surface.observe({ pixelFallback: true }, operation())).rejects.toBe(TIMEOUT);
  });

  it('does not turn an ordinary tree-only request into a screenshot', async () => {
    const { surface, screenshot } = await setup();
    await expect(surface.observe({}, operation())).rejects.toBe(TIMEOUT);
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('preserves the fallback reserve when a concurrent pixel mask probe stalls', async () => {
    const { surface, masks, screenshot } = await setup();
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    masks[0]!.count.mockImplementationOnce(() => new Promise(() => undefined));
    vi.mocked(captureDocument).mockImplementation(async (_deps, _host, options) => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, options.deadline - Date.now())));
      throw TIMEOUT;
    });
    const captured = await surface.observe({ pixels: true, pixelFallback: true }, operation());
    expect(captured.treeUnavailable).toBe(true);
    expect(screenshot).toHaveBeenCalledOnce();
  });

  it('preserves a hard failure from the fallback screenshot', async () => {
    const { surface, screenshot } = await setup();
    const error = new TestError('POLICY_DENIED', 'pixels denied');
    screenshot.mockRejectedValue(error);
    await expect(surface.observe({ pixelFallback: true }, operation())).rejects.toBe(error);
  });

  it.each(['POLICY_DENIED', 'CANCELLED'] as const)('preserves %s instead of falling back', async (code) => {
    const { surface, screenshot } = await setup();
    const error = code === 'POLICY_DENIED' ? new TestError(code, 'stop') : new EngineError(code, 'stop', { retryable: false });
    vi.mocked(captureDocument).mockRejectedValue(error);
    await expect(surface.observe({ pixelFallback: true }, operation())).rejects.toBe(error);
    expect(screenshot).not.toHaveBeenCalled();
  });

  it('preserves cancellation while the fallback screenshot is in flight', async () => {
    const { surface, screenshot } = await setup();
    const controller = new AbortController();
    screenshot.mockImplementation(async () => { controller.abort(); return Buffer.from([1]); });
    await expect(surface.observe({ pixelFallback: true }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
