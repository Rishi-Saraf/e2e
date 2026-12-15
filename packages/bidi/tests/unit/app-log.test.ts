import type { EngineEvent } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { fakeBrowser, listening, operation, started, startedWorker } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

type LogEvent = Extract<EngineEvent, { type: 'console' | 'pageError' }>;

/** A handle on a fake Firefox, which reports a page's log as `log.entryAdded`, that keeps every `console` and `pageError` event it reports. */
async function logging() {
  const fake = fakeBrowser('firefox');
  const entries: LogEvent[] = [];
  const surface = await started(fake, { browser: 'firefox' }, listening(undefined, {
    onEvent: (event) => {
      if (event.type === 'console' || event.type === 'pageError') entries.push(event);
    },
  }));
  const realm = { realm: 'r', context: 'tab2' };
  const frame = (line: number, column: number, url = 'https://app.test/app.js', functionName = 'load') => ({ url, lineNumber: line, columnNumber: column, functionName });
  const consoleCall = (level: string, text: string | null, context = 'tab2', frames = [frame(11, 4)]) =>
    fake.emit('log.entryAdded', { type: 'console', method: 'log', args: [], level, text, timestamp: 0, source: { ...realm, context }, stackTrace: { callFrames: frames } });
  const thrown = (text: string, frames = [frame(2, 0, 'https://app.test/app.js', 'boom'), frame(9, 8, 'https://app.test/app.js', '')]) =>
    fake.emit('log.entryAdded', { type: 'javascript', level: 'error', text, timestamp: 0, source: realm, stackTrace: { callFrames: frames } });
  return { fake, surface, entries, consoleCall, thrown, frame };
}

describe('bidi app log', () => {
  it('declares console entries and uncaught errors', async () => {
    const worker = await startedWorker(fakeBrowser());
    const handle = await worker.open(listening());
    expect(handle.logs).toBe(true);
    expect(handle.errors).toBe(true);
  });

  it('reports each console level with where it was logged, counted from 1', async () => {
    const { entries, consoleCall } = await logging();
    consoleCall('error', 'failed');
    consoleCall('warn', 'careful');
    consoleCall('info', 'note');
    consoleCall('debug', 'detail');
    expect(entries).toEqual([
      { type: 'console', level: 'error', text: 'failed', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 12, column: 5 } },
      { type: 'console', level: 'warning', text: 'careful', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 12, column: 5 } },
      { type: 'console', level: 'info', text: 'note', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 12, column: 5 } },
      { type: 'console', level: 'debug', text: 'detail', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 12, column: 5 } },
    ]);
  });

  it('leaves out a location with no URL, a position of -1, and blank text', async () => {
    const { entries, consoleCall, frame } = await logging();
    consoleCall('info', 'from the console', 'tab2', [{ url: '', lineNumber: 0, columnNumber: 0, functionName: '' }]);
    consoleCall('info', 'no stack', 'tab2', []);
    consoleCall('info', 'no position', 'tab2', [frame(-1, -1)]);
    consoleCall('info', 'no column', 'tab2', [frame(0, -1)]);
    consoleCall('info', '   ');
    consoleCall('info', null);
    expect(entries).toEqual([
      { type: 'console', level: 'info', text: 'from the console', screenId: 'tab-1', firstScreen: true },
      { type: 'console', level: 'info', text: 'no stack', screenId: 'tab-1', firstScreen: true },
      { type: 'console', level: 'info', text: 'no position', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js' } },
      { type: 'console', level: 'info', text: 'no column', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 1 } },
    ]);
  });

  it('reports an app\'s own console call that starts like a browser\'s failed load', async () => {
    const { entries, consoleCall } = await logging();
    consoleCall('error', 'Failed to load resource: invoice');
    expect(entries).toEqual([
      { type: 'console', level: 'error', text: 'Failed to load resource: invoice', screenId: 'tab-1', firstScreen: true, location: { url: 'https://app.test/app.js', line: 12, column: 5 } },
    ]);
  });

  it('reports an uncaught error with its name, message, and stack', async () => {
    const { entries, thrown } = await logging();
    thrown('TypeError: x is undefined');
    thrown('a string the page rejected with', []);
    expect(entries).toEqual([
      {
        type: 'pageError',
        screenId: 'tab-1',
        firstScreen: true,
        error: {
          name: 'TypeError',
          message: 'x is undefined',
          stack: 'TypeError: x is undefined\n    at boom (https://app.test/app.js:3:1)\n    at https://app.test/app.js:10:9',
        },
      },
      {
        type: 'pageError',
        screenId: 'tab-1',
        firstScreen: true,
        error: { name: '', message: 'a string the page rejected with', stack: '' },
      },
    ]);
  });

  it('reads an uncaught error\'s name past the browser\'s "Uncaught" and with no message', async () => {
    const { entries, thrown, frame } = await logging();
    thrown('Uncaught (in promise) TypeError: x is undefined', [frame(-1, -1, 'https://app.test/app.js', 'boom')]);
    thrown('Uncaught TypeError');
    thrown('RangeError: ', []);
    expect(entries.map((entry) => (entry.type === 'pageError' ? entry.error : undefined))).toEqual([
      { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at boom (https://app.test/app.js)' },
      { name: 'TypeError', message: '', stack: 'TypeError\n    at boom (https://app.test/app.js:3:1)\n    at https://app.test/app.js:10:9' },
      { name: 'RangeError', message: '', stack: '' },
    ]);
    expect(entries.every((entry) => entry.type === 'pageError')).toBe(true);
  });

  it('reports a rejection with an empty string as an uncaught error', async () => {
    const { entries, thrown } = await logging();
    thrown('', []);
    thrown('Uncaught (in promise) ', []);
    expect(entries).toEqual([
      { type: 'pageError', screenId: 'tab-1', firstScreen: true, error: { name: '', message: '', stack: '' } },
      { type: 'pageError', screenId: 'tab-1', firstScreen: true, error: { name: '', message: '', stack: '' } },
    ]);
  });

  it('names the tab an entry came from, a frame\'s too, and ignores contexts of no tab of the attempt', async () => {
    const { fake, surface, entries, consoleCall } = await logging();
    await surface.openTab(operation());
    fake.emit('browsingContext.contextCreated', { context: 'frame', parent: 'tab3', url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    consoleCall('info', 'second tab', 'tab3');
    consoleCall('info', 'second tab\'s frame', 'frame');
    consoleCall('info', 'first tab', 'tab2');
    consoleCall('info', 'another user context', 'elsewhere');
    expect(entries.map(({ text, screenId, firstScreen }) => ({ text, screenId, firstScreen }))).toEqual([
      { text: 'second tab', screenId: 'tab-2', firstScreen: undefined },
      { text: 'second tab\'s frame', screenId: 'tab-2', firstScreen: undefined },
      { text: 'first tab', screenId: 'tab-1', firstScreen: true },
    ]);
  });
});
