/**
 * `browser.back()`, `browser.forward()`, and the handle's `back` in a real browser:
 * a move to an entry the tab has lands there, whatever kind of entry it is,
 * and a move with no entry to go to fails with the direction and leaves the
 * tab where it was, on Chromium also while the page navigates itself.
 * Firefox and WebKit run where Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserName } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import type { WebWorker } from '../../src/worker.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, browserOf, call, openHandle, startWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

const NO_PAGE_BEFORE = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go back to' };
const NO_PAGE_AFTER = { code: 'NOT_ACTIONABLE', message: 'the tab has no page to go forward to' };

const browsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

describe.concurrent.each(browsers)('history moves in $name', ({ name, installed }) => {
  let app: FixtureApp;
  let worker: WebWorker;

  beforeAll(async () => {
    if (!installed) return;
    app = await startFixtureApp();
    ({ worker } = await startWorker({ browser: name }, { app: appAt(`${app.url}/`) }));
  });

  afterAll(async () => {
    // beforeAll may have failed part-way; tear down only what exists.
    try {
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    } finally {
      await app?.close();
    }
  });

  /** Runs `body` on a handle of its own on the worker's one browser, as the runner runs each test. */
  async function attempt(body: (browser: Browser, handle: PlaywrightSurface) => Promise<void>): Promise<void> {
    const opened = await openHandle(worker);
    try {
      await body(browserOf(opened.handle, [], { action: 30_000, test: 30_000 }), opened.handle);
    } finally {
      await opened.close();
    }
  }

  /** Runs `script` in the page, for a page that changes its own history. */
  async function inPage(browser: Browser, script: string): Promise<void> {
    await browser.evaluate(`(() => { ${script}; return null; })()`);
  }

  /**
   * Opens the app and goes back to the tab's first entry: Chromium and
   * WebKit keep the `about:blank` the engine's tab opens on as an entry
   * before the app's.
   */
  async function atFirstEntry(browser: Browser): Promise<string> {
    await browser.goto('/');
    if ((await browser.evaluate(() => history.length)) > 1) await browser.back();
    return browser.url();
  }

  /**
   * Has the page call `replaceState` on its current entry, at the same URL,
   * until its document closes. Browsers clamp intervals, and WebKit ignores
   * calls past 100 in 10 seconds.
   */
  async function keepReplacingState(browser: Browser, intervalMs = 1): Promise<void> {
    await inPage(browser, `
      const replace = () => history.replaceState(history.state, '');
      replace();
      setInterval(replace, ${intervalMs});
    `);
  }

  describe('with no page to go to', { concurrent: false }, () => {
    it.skipIf(!installed)('back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        const first = await atFirstEntry(browser);
        await expect(browser.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.url()).toBe(first);
      });
    });

    it.skipIf(!installed)('screen.back on the first entry of a fresh tab fails and leaves the URL', async () => {
      await attempt(async (browser, handle) => {
        const first = await atFirstEntry(browser);
        await expect(handle.back(operation())).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.url()).toBe(first);
      });
    });

    it.skipIf(!installed)('forward at the end of history after goto fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.goto('/form');
        await expect(browser.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('forward after pushState fails and leaves the pushed URL', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await expect(browser.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        expect(await browser.url()).toBe(`${app.url}/next`);
      });
    });

    it.skipIf(!installed)('back in a tab a target="_blank" link opened fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.waitForPopup(() => inPage(browser, "Object.assign(document.body.appendChild(document.createElement('a')), { href: '/form', target: '_blank' }).click()"));
        await expect(browser.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back in a tab window.open(url) opened fails and leaves the URL', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.waitForPopup(() => inPage(browser, "window.open('/form')"));
        await expect(browser.back()).rejects.toMatchObject(NO_PAGE_BEFORE);
        expect(await browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(name !== 'chromium')('on Chromium, forward fails every time while the page keeps calling replaceState', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await keepReplacingState(browser);
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
        expect(await browser.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(name !== 'chromium')('on Chromium, forward fails every time while the page keeps calling pushState', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, `
          let count = 0;
          const push = () => history.pushState({}, '', \`/pushed-\${count += 1}\`);
          push();
          setInterval(push, 1);
        `);
        for (let round = 0; round < 50; round += 1) {
          await expect(browser.forward()).rejects.toMatchObject(NO_PAGE_AFTER);
        }
      });
    });
  });

  describe('to a page the tab has', { concurrent: false }, () => {
    it.skipIf(name === 'firefox' || !installed)('back from the first page a fresh tab loads goes to the about:blank it started on', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.back();
        expect(await browser.url()).toBe('about:blank');
        await browser.forward();
        expect(await browser.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on the previous and next document', async () => {
      await attempt(async (browser, handle) => {
        await browser.goto('/');
        await browser.goto('/form');
        await browser.back();
        expect(await browser.url()).toBe(`${app.url}/`);
        await browser.forward();
        expect(await browser.url()).toBe(`${app.url}/form`);
        await handle.back(operation());
        expect(await browser.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on entries pushState added', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        await browser.back();
        expect(await browser.url()).toBe(`${app.url}/`);
        await browser.forward();
        expect(await browser.url()).toBe(`${app.url}/next`);
      });
    });

    it.skipIf(!installed)('back and forward land on an entry pushState added at the same URL', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "history.pushState({ copy: true }, '', location.href)");
        await browser.back();
        expect(await browser.evaluate(() => history.state)).toBe(null);
        await browser.forward();
        expect(await browser.evaluate(() => history.state)).toEqual({ copy: true });
        expect(await browser.url()).toBe(`${app.url}/`);
      });
    });

    it.skipIf(!installed)('back and forward land on fragment entries', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "location.hash = 'section'");
        await browser.back();
        expect(await browser.url()).toBe(`${app.url}/`);
        await browser.forward();
        expect(await browser.url()).toBe(`${app.url}/#section`);
      });
    });

    it.skipIf(!installed)('back lands on the page a redirect led to', async () => {
      await attempt(async (browser) => {
        app.redirects.set('/moved', '/form');
        await browser.goto('/moved');
        await browser.goto('/');
        await browser.back();
        expect(await browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back to an entry whose popstate handler redirects passes and ends on the redirect', async ({ expect: assert }) => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "history.pushState({}, '', '/next'); addEventListener('popstate', () => location.replace('/form'))");
        await browser.back();
        await assert.poll(() => browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back and forward between entries of one document pass every time while the page keeps calling replaceState', async ({ expect: assert }) => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await inPage(browser, "history.pushState({}, '', '/next')");
        // Give Firefox's history traversal time between replacements, while
        // the page keeps rewriting its entry through each move and URL check.
        await keepReplacingState(browser, 16);
        await inPage(browser, `
          window.historyReplacementsDuringMoves = 0;
          addEventListener('popstate', () => {
            history.replaceState(history.state, '');
            window.historyReplacementsDuringMoves += 1;
          });
        `);
        const replacements = () => browser.evaluate<number>('window.historyReplacementsDuringMoves');
        for (let round = 0; round < 3; round += 1) {
          for (const [move, destination] of [['back', '/'], ['forward', '/next']] as const) {
            const before = await replacements();
            await browser[move]();
            await assert.poll(async () => ({
              url: await browser.url(),
              keptReplacing: await replacements() > before,
            }), { timeout: 5_000 }).toEqual({ url: `${app.url}${destination}`, keptReplacing: true });
          }
        }
      });
    });

    it.skipIf(!installed)('back to another document that answers slowly passes while the page keeps calling replaceState', async ({ expect: assert }) => {
      await attempt(async (browser) => {
        await browser.route('**/form', async (route) => {
          await setTimeout(80);
          await route.fulfill({ contentType: 'text/html', body: '<title>Slow form</title>' });
        });
        await browser.goto('/form');
        await browser.goto('/');
        await keepReplacingState(browser);
        // FIXME: Playwright ends its wait for the move at the page's own
        // `replaceState`, a navigation of the main frame, before the slow
        // document commits, on main too, so the title is polled. This test
        // is about the call not failing.
        await browser.back();
        await assert.poll(() => browser.title(), { timeout: 5_000 }).toBe('Slow form');
        assert(await browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('forward is not held behind a pending slow navigation: it reports the aborted navigation and the tab goes forward', async ({ expect: assert }) => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.goto('/form');
        await browser.back();
        await inPage(browser, "location.href = '/slow'");
        await assert(browser.forward()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
        await assert.poll(() => browser.url()).toBe(`${app.url}/form`);
      });
    });

    it.skipIf(!installed)('back with a budget too small to finish fails with OPERATION_TIMEOUT', async () => {
      await attempt(async (browser) => {
        await browser.goto('/');
        await browser.goto('/form');
        // Whether the tab moves later is not checked: a move sent with time
        // left lands after the timeout, as before, and no public call holds
        // Chromium's history read until the budget is spent.
        await expect(browser.back({ timeout: 1 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      });
    });
  });
});
