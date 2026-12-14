/** A browser the surface drives over a connection nothing real is behind: each test answers the commands it cares about. */

import type { EngineCall, EngineEvent, EngineOpenOptions, EngineStartOptions } from '@e2e-dev/core/engine';
import { vi } from 'vitest';
import { launchBrowser, type LaunchedBrowser } from '../../../src/launch/launch.ts';
import { resolveOptions, type BidiOptions } from '../../../src/options.ts';
import { BidiConnection, type BidiTransport } from '../../../src/protocol/connection.ts';
import type { BidiSurface } from '../../../src/surface.ts';
import { BidiWorker } from '../../../src/worker.ts';

/** A command the fake browser received. */
interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** What the fake browser answers a command with: a result, or a protocol error. */
export type Answer = { readonly result: unknown } | { readonly error: string };

/**
 * A browser that answers each command, through `answers` where a test set
 * one for its method; `emit` sends an event. One tab is in front of its
 * window, as in a browser: the last one created in front, or the last one
 * whose `browsingContext.activate` was answered, since a browser has not
 * moved a tab forward until it says so. `front` names it, `bringToFront` is
 * the browser putting one there itself (a popup), and `landed` is the tab
 * each pointer or key input reached: the one in front as it arrived, as on
 * Firefox, whichever tab the command named.
 */
export function fakeBrowser(name: LaunchedBrowser['name'] = 'chromium') {
  const sent: Sent[] = [];
  let receive: (message: string) => void = () => undefined;
  let nextContext = 0;
  let front: string | undefined;
  const landed: (string | undefined)[] = [];
  const answers = new Map<string, (params: Record<string, unknown>) => Answer | Promise<Answer>>();
  const fallback = (method: string, params: Record<string, unknown>): Answer => {
    if (method === 'browser.createUserContext') return { result: { userContext: `uc${(nextContext += 1)}` } };
    if (method === 'browsingContext.create') {
      const context = `tab${(nextContext += 1)}`;
      if (params['background'] !== true) front = context;
      return { result: { context } };
    }
    if (method === 'script.addPreloadScript') return { result: { script: 'preload' } };
    return { result: {} };
  };
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
      sent.push({ method, params });
      if (method === 'input.performActions') landed.push(front);
      void Promise.resolve(answers.get(method)?.(params) ?? fallback(method, params)).then((answer) => {
        if (method === 'browsingContext.activate' && !('error' in answer)) front = String(params['context']);
        receive(JSON.stringify('error' in answer ? { type: 'error', id, error: answer.error, message: '' } : { type: 'success', id, result: answer.result }));
      });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  const browser: LaunchedBrowser = { name, version: '1', connection: new BidiConnection(transport), lostReason: undefined, running: true, close: () => Promise.resolve() };
  return {
    browser,
    sent,
    answers,
    emit: (method: string, params: unknown) => receive(JSON.stringify({ type: 'event', method, params })),
    calls: (method: string) => sent.filter((each) => each.method === method),
    front: () => front,
    landed,
    bringToFront: (context: string) => {
      front = context;
    },
  };
}

/** A promise and the function that settles it. */
export function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

export const signal = new AbortController().signal;
const startOptions: EngineStartOptions<undefined> = { projectRoot: process.cwd(), app: { declared: {}, base: { origin: 'http://localhost', href: 'http://localhost/', basePath: '/' } }, headed: false, signal, onEvent: () => undefined };
export const operation = (timeoutMs = 5_000, screenId?: string): EngineCall => ({ signal, timeoutMs, origin: 'test', ...(screenId === undefined ? {} : { screenId }) });
export const cleanup = { signal };

/** What a handle reported: its events, and apart from them its failures no step awaited. */
export interface Heard {
  readonly events: EngineEvent[];
  readonly errors: unknown[];
}

/** Open options that keep what the handle reports in `heard`. */
export function listening(heard: Heard = { events: [], errors: [] }, extra: Partial<EngineOpenOptions> = {}): EngineOpenOptions & { readonly heard: Heard } {
  return { signal, onEvent: (event) => (event.type === 'error' ? heard.errors.push(event.error) : heard.events.push(event)), ...extra, heard };
}

/** A worker started on the fake. The test file mocks `launchBrowser`. */
export async function startedWorker(fake: ReturnType<typeof fakeBrowser>, options: BidiOptions = {}): Promise<BidiWorker> {
  vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
  return await BidiWorker.start(resolveOptions({ executablePath: process.execPath, ...options }), startOptions);
}

/** A handle open on a worker started on the fake, with what it reports kept in `heard`. */
export async function started(fake: ReturnType<typeof fakeBrowser>, options: BidiOptions = {}, open: EngineOpenOptions = listening()): Promise<BidiSurface> {
  const worker = await startedWorker(fake, options);
  return await withTab(worker, open);
}

/** A surface with one tab ready for input. */
export async function withTab(worker: BidiWorker, open: EngineOpenOptions = listening()): Promise<BidiSurface> {
  const surface = await worker.openSurface(open);
  await surface.openTab(operation());
  return surface;
}
