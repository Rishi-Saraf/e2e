/**
 * `browser.name` and `browser.version` against real browsers: the name is
 * the engine the target drives, and the version is the one the running
 * browser reports, checked against what its own page says, for a launched
 * browser and for one attached over CDP. Firefox and WebKit run where
 * Playwright's builds are installed.
 */

import { existsSync } from 'node:fs';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserName, WebOptions } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { appAt, browserOf, call, openHandle, startWorker, testStep, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

/** What the page itself knows of its browser's version: the full one on Chromium, the user agent's elsewhere. */
function pageVersion(browser: Browser): Promise<string> {
  return browser.evaluate(async () => {
    const data = (navigator as Navigator & {
      userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ fullVersionList: { brand: string; version: string }[] }> };
    }).userAgentData;
    if (data === undefined) return navigator.userAgent;
    const { fullVersionList } = await data.getHighEntropyValues(['fullVersionList']);
    return fullVersionList.map((entry) => `${entry.brand}/${entry.version}`).join(' ');
  });
}

let app: FixtureApp;
const defaultWorkers = new Map<BrowserName, WebWorker>();

beforeAll(async () => {
  app = await startFixtureApp();
});

afterAll(async () => {
  try {
    await Promise.all(Array.from(defaultWorkers.values(), (worker) => worker.dispose({ signal: AbortSignal.timeout(30_000) })));
  } finally {
    await app?.close();
  }
});

type WithBrowser = (browser: Browser, running: { worker: WebWorker; opened: OpenedHandle }) => Promise<void>;

/** `context.browser` over `handle`. */
function fixtureOf(handle: PlaywrightSurface): Browser {
  return browserOf(handle, [], { action: 30_000, test: 30_000 });
}

async function withHandle(worker: WebWorker, body: WithBrowser): Promise<void> {
  const opened = await openHandle(worker);
  try {
    await body(fixtureOf(opened.handle), { worker, opened });
  } finally {
    await opened.close();
  }
}

async function withDefaultBrowser(browser: BrowserName, body: WithBrowser): Promise<void> {
  let worker = defaultWorkers.get(browser);
  if (worker === undefined) {
    const options = browser === 'chromium' ? {} : { browser };
    ({ worker } = await startWorker(options, { app: appAt(`${app.url}/`) }));
    defaultWorkers.set(browser, worker);
  }
  await withHandle(worker, body);
}

async function withBrowser(options: WebOptions, body: WithBrowser): Promise<void> {
  const { worker } = await startWorker(options, { app: appAt(`${app.url}/`) });
  try {
    await withHandle(worker, body);
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }
}

const browsers: readonly { name: BrowserName; installed: boolean; inPage: (version: string) => string }[] = [
  { name: 'chromium', installed: true, inPage: (version) => `/${version}` },
  { name: 'firefox', installed: existsSync(firefox.executablePath()), inPage: (version) => `Firefox/${version.split('.')[0]}.` },
  { name: 'webkit', installed: existsSync(webkit.executablePath()), inPage: (version) => `Version/${version}` },
];

describe.each(browsers)('browser identity in $name', ({ name, installed, inPage }) => {
  it.skipIf(!installed)('names the engine and reports the version the page itself reports', async () => {
    await withDefaultBrowser(name, async (browser) => {
      // Before any page opens: a test skips on the browser first.
      expect(browser.name).toBe(name);
      expect(browser.version).toMatch(/^\d+(\.\d+)+$/);
      await browser.goto('/');
      expect(await pageVersion(browser)).toContain(inPage(browser.version));
    });
  }, 60_000);

  it.skipIf(!installed)('keeps the real version when the target overrides the user agent', async () => {
    let real = '';
    await withDefaultBrowser(name, async (browser) => { real = browser.version; });
    await withBrowser({ browser: name, userAgent: 'Custom/1.0' }, async (browser, { opened }) => {
      await browser.goto('/');
      expect(await browser.evaluate(() => navigator.userAgent)).toBe('Custom/1.0');
      expect(browser.version).toBe(real);
      expect(browser.name).toBe(name);
      await expect(opened.handle.info(call())).resolves.toEqual({ browser: `${name} ${real}`, 'user agent': 'Custom/1.0' });
    });
  }, 60_000);
});

describe('browser identity over CDP', () => {
  let chrome: RemoteChrome;

  beforeAll(async () => {
    chrome = await launchRemoteChrome();
  }, 60_000);

  afterAll(async () => {
    if (chrome !== undefined) await closeRemoteChrome(chrome);
  });

  it('reports the attached browser by what its own DevTools endpoint reports', async () => {
    const { port } = new URL(chrome.endpoint);
    const reported = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { Browser: string };
    await withBrowser({ connect: { cdpEndpoint: () => chrome.endpoint } }, async (browser) => {
      expect(browser.name).toBe('chromium');
      expect(reported.Browser.split('/')[1]).toBe(browser.version);
    });
  }, 60_000);
});

describe('what a handle adds to context', () => {
  it('puts the browser members on context flat, names the browser in metadata, and keeps browser as the deprecated alias', async () => {
    await withDefaultBrowser('chromium', async (browser, { opened }) => {
      const extension = opened.handle.extend(testStep());
      const members: Record<string, unknown> = { ...extension.context };
      expect(typeof members['cookies']).toBe('function');
      // Navigation and input are the screen's now; the deprecated alias keeps them.
      for (const member of ['goto', 'reload', 'back', 'forward', 'keyboard', 'mouse']) expect(members).not.toHaveProperty(member);
      expect(typeof extension.aliases?.browser.goto).toBe('function');
      expect(members).not.toHaveProperty('name');
      expect(members).not.toHaveProperty('version');
      expect({ ...extension.metadata }).toEqual({ browser: browser.name, version: browser.version });
      expect(extension.aliases?.browser.name).toBe('chromium');
      const brand = Symbol.for('e2e.expectation.v1');
      expect(Reflect.has(extension.context!, brand)).toBe(false);
      expect(Reflect.has(browser, brand)).toBe(true);
    });
  }, 60_000);
});

describe('browser identity outside its handle', () => {
  it('is INVALID_STATE once the handle closed, not a stale answer', async () => {
    await withDefaultBrowser('chromium', async (browser, { opened }) => {
      expect(browser.version).not.toBe('');
      await opened.close();
      expect(() => browser.name).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => browser.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    });
  }, 60_000);

  it('stays INVALID_STATE on a fixture kept while the next handle runs, whose browser is not its own', async () => {
    await withDefaultBrowser('chromium', async (browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        expect(() => browser.name).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => browser.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(fixtureOf(next.handle).version).toMatch(/^\d+(\.\d+)+$/);
      } finally {
        await next.close();
      }
    });
  }, 60_000);

  it('is INVALID_STATE on a fixture first made after its handle closed, while the next one runs', async () => {
    await withDefaultBrowser('chromium', async (_browser, { opened, worker }) => {
      await opened.close();
      const next = await openHandle(worker);
      try {
        const late = fixtureOf(opened.handle);
        expect(() => late.name).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
        expect(() => late.version).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      } finally {
        await next.close();
      }
    });
  }, 60_000);
});
