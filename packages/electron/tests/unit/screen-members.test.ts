import { FIRST_SCREEN, type Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { AppProcess } from '../../src/app-process.ts';
import { createScreenMembers } from '../../src/screen-members.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSteps } from './helpers/steps.ts';
import { call, testSurface } from './helpers/surface.ts';

/** A screen's members, with steps whose calls name `screen`. */
function members(surface: ElectronSurface, screen: string) {
  return createScreenMembers(surface, {} as Screen, testSteps(1_000, { screenId: screen }));
}

describe('a screen of an app that is not running', () => {
  it('fails url(), evaluate(), and reload() with INVALID_STATE, on `screen` and on a window by id', async () => {
    const surface = testSurface();
    const notRunning = { code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) };
    await expect(members(surface, FIRST_SCREEN).url()).rejects.toMatchObject(notRunning);
    await expect(members(surface, FIRST_SCREEN).evaluate(() => 1)).rejects.toMatchObject(notRunning);
    await expect(members(surface, FIRST_SCREEN).reload()).rejects.toMatchObject(notRunning);
    await expect(members(surface, '1').url()).rejects.toMatchObject(notRunning);
    await expect(members(surface, '1').evaluate(() => 1)).rejects.toMatchObject(notRunning);
  });

  it('fails focus and close the same way, and input with INVALID_STATE', async () => {
    const surface = testSurface();
    expect(() => surface.screenWindow(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) }));
    expect(() => surface.screenWindow('1')).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    await expect(surface.pressKey('Enter', call(1_000, undefined, FIRST_SCREEN))).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) });
  });
});

describe('a screen\'s waitForURL while the app quits', () => {
  it.each([FIRST_SCREEN, '2'])('waits for the app to exit after all windows close on screen %s', async (screen) => {
    const surface = testSurface();
    let running = true;
    // The app closes its windows before its process exits: a moment where it runs with none open.
    Object.defineProperty((surface as unknown as { app: object }).app, 'running', { get: () => running });
    let settled = false;
    const waiting = members(surface, screen).waitForURL(/never\.html$/, { timeout: 5_000 }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    running = false;
    await expect(waiting).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) });
  });
});

describe('screens.list', () => {
  /** Register a page with just the members a listing reads. */
  function addPage(surface: ElectronSurface, address: string, title: () => Promise<string>, isClosed = () => false): void {
    const windows = (surface as unknown as { windowList: { add(page: unknown): unknown } }).windowList;
    windows.add({ url: () => address, title, isClosed, on: () => undefined });
  }

  it('shares one OS title read and keeps titles on their screens when a window closes', async () => {
    const surface = testSurface();
    let closed = false;
    addPage(surface, 'https://app.example/first', async () => '', () => closed);
    addPage(surface, 'file:///private/notes.html', async () => '');
    addPage(surface, 'https://app.example/second', async () => '');
    const read = vi.spyOn(AppProcess.prototype, 'windowTitles').mockImplementation(async () => {
      closed = true;
      return ['First', 'Second'];
    });
    try {
      expect((await surface.screens(call())).map(({ title }) => title)).toEqual(['', 'Second']);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0]?.[0].map((page) => page.url())).toEqual(['https://app.example/first', 'https://app.example/second']);
    } finally {
      read.mockRestore();
    }
  });

  it('keeps the open titles on the last millisecond of a screen wait', async () => {
    const surface = testSurface();
    for (const title of ['Sign In', 'Settings']) {
      addPage(surface, 'https://app.example/', () => new Promise((resolve) => setTimeout(resolve, 10, title)));
    }
    expect((await surface.screens(call(1))).map((window) => window.title)).toEqual(['Sign In', 'Settings']);
  });

  it('lists a window that left the app\'s directory with no title', async () => {
    const surface = testSurface();
    addPage(surface, 'https://app.example/', async () => 'Checkout');
    // No app directory is known here, so every local file is outside it.
    addPage(surface, 'file:///Users/someone/notes.html', async () => 'Private notes');
    expect((await surface.screens(call())).map(({ title, location, focused }) => [title, location, focused])).toEqual([
      ['Checkout', 'https://app.example/', true],
      ['', 'file:///Users/someone/notes.html', false],
    ]);
  });
});
