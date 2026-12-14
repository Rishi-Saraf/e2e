/**
 * Media emulation in a real browser: `web({ colorScheme, reducedMotion })`
 * and `context.emulateMedia` reach the page's own `@media` rules, not only
 * `matchMedia`, from the first paint of every page the attempt opens, through
 * `app.open({ restart: true })` and `context.storage.clear()`. Driven through the engine and
 * the `browser` fixture, as the attempt executor drives them.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { surfaceOf, type Browser, type WebEngine, type WebMedia, type WebOptions } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, browserOf, call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

const operation = () => call({ timeoutMs: 30_000 });

/** One worker of a configured engine and the handle it opened. */
interface Booted {
  readonly engine: WebEngine;
  readonly worker: WebWorker;
  readonly opened: OpenedHandle;
  readonly handle: PlaywrightSurface;
}

/** What the media page shows: its paragraph's computed style, what `matchMedia` reports now, and what its head script read before first paint. */
interface MediaReading {
  readonly color: string;
  readonly transition: string;
  readonly dark: boolean;
  readonly reduce: boolean;
  readonly atLoad: { readonly dark: boolean; readonly reduce: boolean };
}

const LIGHT = 'rgb(0, 0, 0)';
const DARK = 'rgb(255, 255, 255)';

describe('media emulation', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Starts one worker of `web(options)` and opens a handle, with no page open yet. */
  async function boot(options: WebOptions): Promise<Booted> {
    const { engine, worker } = await startWorker(options, { app: appAt(`${app.url}/`) });
    const opened = await openHandle(worker);
    return { engine, worker, opened, handle: opened.handle };
  }

  async function shutdown(booted: Booted): Promise<void> {
    await booted.opened.close();
    await booted.worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }

  function fixtureOf(booted: Booted): Browser {
    return browserOf(booted.handle, [], { action: 30_000, test: 30_000 });
  }

  async function openMedia(booted: Booted): Promise<MediaReading> {
    await booted.handle.navigate({ url: `${app.url}/media` }, operation());
    return read(booted);
  }

  function read(booted: Booted): Promise<MediaReading> {
    return surfaceOf(booted.handle)!.page().evaluate(() => {
      const style = getComputedStyle(document.querySelector('p')!);
      return {
        color: style.color,
        transition: style.transitionDuration,
        dark: matchMedia('(prefers-color-scheme: dark)').matches,
        reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
        atLoad: (window as unknown as { atLoad: MediaReading['atLoad'] }).atLoad,
      };
    });
  }

  /** The reading of a page that loaded with `media` in force. */
  function loadedWith(media: { dark: boolean; reduce: boolean }): MediaReading {
    return { color: media.dark ? DARK : LIGHT, transition: media.reduce ? '0s' : '0.3s', ...media, atLoad: media };
  }

  it('loads every page with the configured media, after a restart and a context reset too', async () => {
    const booted = await boot({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const expected = loadedWith({ dark: true, reduce: true });
    try {
      expect(await openMedia(booted)).toEqual(expected);
      await booted.handle.openApp({ restart: true }, operation());
      expect(await openMedia(booted)).toEqual(expected);
      await booted.handle.reset(operation());
      expect(await openMedia(booted)).toEqual(expected);
    } finally {
      await shutdown(booted);
    }
  });

  it('leaves the browser\'s own media when none is configured', async () => {
    const booted = await boot({});
    try {
      expect(await openMedia(booted)).toEqual(loadedWith({ dark: false, reduce: false }));
    } finally {
      await shutdown(booted);
    }
  });

  it('emulates media set before the first navigation from first paint, and holds a change for the rest of the attempt', async () => {
    const booted = await boot({ colorScheme: 'dark' });
    const browser = fixtureOf(booted);
    try {
      await browser.emulateMedia({ reducedMotion: 'reduce' });
      expect(await openMedia(booted)).toEqual(loadedWith({ dark: true, reduce: true }));
      // A change applies to the open page at once; a feature left out keeps its value.
      await browser.emulateMedia({ colorScheme: 'light' });
      expect(await read(booted)).toEqual({ ...loadedWith({ dark: false, reduce: true }), atLoad: { dark: true, reduce: true } });
      const expected = loadedWith({ dark: false, reduce: true });
      await booted.handle.openApp({ restart: true }, operation());
      expect(await openMedia(booted)).toEqual(expected);
      await booted.handle.reset(operation());
      expect(await openMedia(booted)).toEqual(expected);
      await browser.emulateMedia({ colorScheme: 'no-preference', reducedMotion: 'no-preference' });
      expect(await read(booted)).toMatchObject({ color: LIGHT, transition: '0.3s', dark: false, reduce: false });
    } finally {
      await shutdown(booted);
    }
  });

  it('gives a tab the app opens itself a test\'s change as it appears and later', async () => {
    const booted = await boot({ colorScheme: 'dark' });
    try {
      await fixtureOf(booted).emulateMedia({ colorScheme: 'light' });
      expect(await openMedia(booted)).toEqual(loadedWith({ dark: false, reduce: false }));
      const live = surfaceOf(booted.handle)!;
      const [popup] = await Promise.all([
        live.context().waitForEvent('page'),
        live.page().evaluate(() => { window.open('/media'); }),
      ]);
      await popup.waitForLoadState('load');
      const now = () => popup.evaluate(() => ({
        dark: matchMedia('(prefers-color-scheme: dark)').matches,
        reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
      }));
      expect(await now()).toEqual({ dark: false, reduce: false });
      await fixtureOf(booted).emulateMedia({ reducedMotion: 'reduce' });
      expect(await now()).toEqual({ dark: false, reduce: true });
      expect(await read(booted)).toMatchObject({ dark: false, reduce: true });
    } finally {
      await shutdown(booted);
    }
  });

  it('refuses a feature it does not emulate and a value outside the ones it takes, changing nothing', async () => {
    const booted = await boot({ colorScheme: 'dark' });
    const browser = fixtureOf(booted);
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_ARGUMENT', message });
    try {
      await expect(browser.emulateMedia({ colorScheme: 'sepia' } as unknown as WebMedia)).rejects.toThrow(
        refused('context.emulateMedia({ colorScheme }) must be "light", "dark", or "no-preference", got "sepia"'),
      );
      await expect(browser.emulateMedia({ forcedColors: 'active' } as unknown as WebMedia)).rejects.toThrow(
        refused('context.emulateMedia options has no key "forcedColors"; it takes colorScheme, reducedMotion'),
      );
      await expect(browser.emulateMedia(undefined as unknown as WebMedia)).rejects.toThrow(
        refused('context.emulateMedia takes { colorScheme?, reducedMotion? }'),
      );
      expect(await openMedia(booted)).toEqual(loadedWith({ dark: true, reduce: false }));
    } finally {
      await shutdown(booted);
    }
  });
});
