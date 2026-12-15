import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineEvent } from '@e2e-dev/core/engine';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AppDownload } from '../../src/app-process.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { call, testSurface } from './helpers/surface.ts';

/** A surface whose app lists its downloads through `downloads`. */
function surfaceWith(downloads: () => Promise<readonly AppDownload[]>, onEvent?: (event: EngineEvent) => void): ElectronSurface {
  const surface = testSurface(onEvent === undefined ? {} : { onEvent });
  Object.assign(Reflect.get(surface, 'app') as object, { downloads });
  return surface;
}

describe('context.waitForDownload with no download', () => {
  it('times out as no download, not as an app that did not answer, when the app answers each read in a few milliseconds', async () => {
    // The last read starts at the deadline, with a millisecond to answer in: fewer than this app takes.
    const surface = surfaceWith(() => new Promise((resolve) => setTimeout(() => resolve([]), 5)));
    await expect(surface.waitForDownload(() => Promise.resolve(), call(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/^no download finished within 300ms; the trigger resolved after \d+ms$/),
    });
  });

  it('says the app did not answer when a read with time left gets no answer', async () => {
    let reads = 0;
    // The first read answers; every later one hangs, as a main process stuck in a loop does.
    const surface = surfaceWith(() => (reads++ === 0 ? Promise.resolve([]) : new Promise(() => undefined)));
    await expect(surface.waitForDownload(() => Promise.resolve(), call(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'no download finished within 300ms: the app\'s main process did not answer',
    });
  });
});

describe('context.waitForDownload with a finished download', () => {
  /** A surface whose first read lists nothing and every later one lists `finished`. */
  const finishing = (finished: AppDownload, events: EngineEvent[]): ElectronSurface => {
    let reads = 0;
    return surfaceWith(() => Promise.resolve(reads++ === 0 ? [] : [finished]), (event) => events.push(event));
  };

  it('hands core the app\'s own file, which the test reads too', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'report.csv');
    writeFileSync(saved, 'a,b');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'report.csv', path: saved, state: 'completed' }, events);
    expect(await surface.waitForDownload(() => Promise.resolve(), call(2_000))).toEqual({ path: saved, suggestedFilename: 'report.csv' });
    expect(events).toEqual([{ type: 'download', data: expect.any(Blob), suggestedFilename: 'report.csv' }]);
    const [event] = events;
    expect(event?.type === 'download' ? await event.data.text() : undefined).toBe('a,b');
    // Nothing was copied beside it.
    expect(readdirSync(dir)).toEqual(['report.csv']);
  });

  it('reports a copy of its own, which a test that deletes its file right away leaves readable', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'report.csv');
    writeFileSync(saved, 'a,b');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'report.csv', path: saved, state: 'completed' }, events);
    await surface.waitForDownload(() => Promise.resolve(), call(2_000));
    rmSync(saved);
    const [event] = events;
    expect(event?.type === 'download' ? await event.data.text() : undefined).toBe('a,b');
  });

  it('reports nothing once its step is cancelled while the copy is being made', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'report.csv');
    writeFileSync(saved, 'a,b');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'report.csv', path: saved, state: 'completed' }, events);
    const cancel = new AbortController();
    // The step is cancelled as the copy starts, after the download finished.
    Object.assign(surface, { scratch: () => (cancel.abort(), path.join(dir, 'scratch')) });
    await expect(surface.waitForDownload(() => Promise.resolve(), call(2_000, cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(events).toEqual([]);
  });

  it('still returns a completed download whose file is gone before core gets it, and reports none', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // The app saved it and it went away before it was opened: the download stays finished.
    const gone = path.join(dir, 'gone.csv');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'gone.csv', path: gone, state: 'completed' }, events);
    expect(await surface.waitForDownload(() => Promise.resolve(), call(2_000))).toEqual({ path: gone, suggestedFilename: 'gone.csv' });
    expect(events).toEqual([]);
  });
});
