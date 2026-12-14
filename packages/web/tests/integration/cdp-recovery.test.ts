/** Real CDP transport drops preserve only the dedicated persistent context, never a replacement. */

import { describe, expect, it, vi } from 'vitest';
import { chromium, type Page } from 'playwright-core';
import { FIRST_SCREEN, type EngineCall } from '@e2e-dev/core/engine';
import { closeRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';
import { call, openHandle } from '../helpers/harness.ts';
import { cdpRecoveryFixture, cleanup, heading, operation } from '../helpers/cdp-recovery.ts';

describe('CDP session recovery', () => {
  const { app, host, fixtureOf, start } = cdpRecoveryFixture();

  it('keeps the exact page, document state, storage, viewport, routes, and dialog handlers', async () => {
    const remote = await host();
    let provisioned = 0;
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => { provisioned += 1; return remote.endpoint; },
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    try {
      const original = handle.requirePage();
      await original.setViewportSize({ width: 800, height: 600 });
      await original.evaluate(() => {
        sessionStorage.setItem('attempt', 'kept');
        localStorage.setItem('login', 'kept');
        document.cookie = 'session=kept';
        (document.querySelector('input[name=user]') as HTMLInputElement).value = 'unsaved';
      });
      const stale = (await handle.locate(heading, operation()))[0]!;
      const observation = await handle.observe({}, operation());
      // Another tab at the same URL makes URL-based selection ambiguous.
      const other = await handle.requireContext().newPage();
      await other.goto(original.url());
      await other.locator('h1').evaluate((node) => { node.textContent = 'Wrong tab'; });

      const fixture = fixtureOf(handle);
      await fixture.route('**/kept-route', (route) => route.fulfill({ body: 'route kept' }));
      await fixture.onDialog('accept');
      await original.context().browser()!.close();

      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      const recovered = handle.requirePage();
      expect(recovered).not.toBe(original);
      expect(await recovered.locator('input[name=user]').inputValue()).toBe('unsaved');
      expect(await recovered.evaluate(() => [sessionStorage.getItem('attempt'), localStorage.getItem('login'), document.cookie]))
        .toEqual(['kept', 'kept', 'session=kept']);
      expect(recovered.viewportSize()).toEqual({ width: 800, height: 600 });
      expect(await recovered.evaluate(async () => (await fetch('/kept-route')).text())).toBe('route kept');
      expect(await recovered.evaluate(() => confirm('Handler survived?'))).toBe(true);
      await expect(handle.perform(stale.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.perform(observation.root.ref, { kind: 'swipe', direction: 'down' }, operation()))
        .rejects.toMatchObject({ code: 'NODE_STALE' });
      await expect(handle.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await handle.observe({}, operation());
      await handle.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation());
      expect(provisioned).toBe(1);
      expect(reconnected).toBe(1);
    } finally {
      const browser = handle.requireContext().browser()!;
      await handle.worker.dispose(cleanup());
      expect(browser.isConnected()).toBe(false);
      expect(remote.proc.exitCode).toBeNull();
      expect(remote.proc.signalCode).toBeNull();
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('refuses a second live handle while reconnectEndpoint is configured, and opens one again once the first closed', async () => {
    // Each attempt provisions a fresh browser, as the persistent mode requires.
    let current = await host();
    let provisions = 0;
    const cdpEndpoint = async (): Promise<string> => {
      if (provisions++ > 0) current = await host();
      return current.endpoint;
    };
    const { handle } = await start({ cdpEndpoint, reconnectEndpoint: () => current.endpoint });
    const { worker } = handle;
    // Two at once, as `context.create()` asks: `reconnectEndpoint(signal)` could not tell which browser dropped.
    await expect(openHandle(worker)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('reconnectEndpoint') });
    await handle.dispose(cleanup());
    const again = await openHandle(worker);
    await again.close();
    await worker.dispose(cleanup());
  }, 60_000);

  it('identifies the persistent browser by its own endpoint, after reconnect too', async () => {
    const remote = await host();
    const { port } = new URL(remote.endpoint);
    const reported = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { Browser: string };
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    // One fixture, as a test body keeps it across the reconnect.
    const fixture = fixtureOf(handle);
    const identity = () => ({ name: fixture.name, version: fixture.version });
    try {
      expect(identity()).toEqual({ name: 'chromium', version: reported.Browser.split('/')[1] });
      const dropped = handle.requireContext().browser()!;
      await dropped.close();
      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      // Both connections reach the same Chrome, so the value cannot tell them apart: the replacement has to be the one asked.
      const replacement = handle.requireContext().browser()!;
      expect(replacement).not.toBe(dropped);
      const asked = vi.spyOn(replacement, 'version');
      expect(identity()).toEqual({ name: 'chromium', version: reported.Browser.split('/')[1] });
      expect(asked).toHaveBeenCalled();
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('emulates the configured and requested media on the persistent page, after reconnect too', async () => {
    const remote = await host();
    const { handle } = await start(
      { cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint },
      { colorScheme: 'dark' },
    );
    const media = () => handle.requirePage().evaluate(() => ({
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
    }));
    try {
      await fixtureOf(handle).emulateMedia({ reducedMotion: 'reduce' });
      expect(await media()).toEqual({ dark: true, reduce: true });
      const [popup] = await Promise.all([
        handle.requireContext().waitForEvent('page'),
        handle.requirePage().evaluate(() => { window.open('/'); }),
      ]);
      await popup.waitForLoadState('load');
      const popupReduced = () => popup.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
      expect(await popupReduced()).toBe(true);
      await handle.requireContext().browser()!.close();
      expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
      expect(await media()).toEqual({ dark: true, reduce: true });
      // The app's own tab outlives the transport, and the new one emulates on it again.
      const reopened = handle.requireContext().pages().find((page) => page.url().endsWith('/') && page !== handle.requirePage());
      expect(reopened).toBeDefined();
      expect(await reopened!.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('keeps the browser offline after reconnect, and puts it back online when the test does', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const answered = (page: Page) => page.evaluate(() => fetch('/form', { cache: 'no-store' }).then((response) => response.ok, () => false));
    const browser = fixtureOf(handle);
    await browser.setNetwork('offline');
    expect(await answered(handle.requirePage())).toBe(false);
    await handle.requireContext().browser()!.close();
    expect((await handle.locate(heading, operation()))[0]?.name).toBe('Login');
    expect(await answered(handle.requirePage())).toBe(false);
    await browser.setNetwork('online');
    expect(await answered(handle.requirePage())).toBe(true);
    // The host's browser outlives an attempt that ended offline, and is online again without it.
    await browser.setNetwork('offline');
    await handle.worker.dispose(cleanup());
    const direct = await chromium.connectOverCDP(remote.endpoint);
    try {
      const page = direct.contexts()[0]?.pages().find((open) => open.url().endsWith('/login'));
      expect(page).toBeDefined();
      expect(await answered(page!)).toBe(true);
    } finally {
      await direct.close();
    }
  }, 60_000);

  it('runs configured and test init scripts once per document, after reconnect too', async () => {
    const remote = await host();
    const { handle } = await start(
      { cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint },
      { initScripts: ["(window.trail ??= []).push('config');"] },
    );
    const trail = () => handle.requirePage().evaluate(() => (window as { trail?: string[] }).trail ?? null);
    try {
      expect(await trail()).toEqual(['config']);
      const fixture = fixtureOf(handle);
      await fixture.addInitScript(() => { ((window as { trail?: string[] }).trail ??= []).push('test'); });
      await handle.navigate({ url: `${app().url}/login` }, operation());
      expect(await trail()).toEqual(['config', 'test']);

      await handle.requireContext().browser()!.close();
      await handle.navigate({ url: `${app().url}/login` }, operation());
      expect(await trail()).toEqual(['config', 'test']);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('fails an uncertain click without reconnecting or dispatching it twice', async () => {
    const remote = await host();
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    try {
      const page = handle.requirePage();
      await page.evaluate(() => {
        sessionStorage.setItem('clicks', '0');
        const button = document.createElement('button');
        button.textContent = 'Purchase';
        button.addEventListener('click', () => {
          sessionStorage.setItem('clicks', String(Number(sessionStorage.getItem('clicks')) + 1));
          // Pause after the mutation so the transport disappears before click completion.
          // oxlint-disable-next-line no-debugger -- a real CDP pause makes the disconnect deterministic
          debugger;
        });
        document.body.append(button);
      });
      const debuggerSession = await page.context().newCDPSession(page);
      await debuggerSession.send('Debugger.enable');
      debuggerSession.once('Debugger.paused', () => { void page.context().browser()!.close(); });
      const [button] = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Purchase', exact: true } } }, operation());
      await expect(handle.perform(button!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ retryable: false });
      expect(reconnected).toBe(0);
      await handle.observe({}, operation());
      expect(await handle.requirePage().evaluate(() => sessionStorage.getItem('clicks'))).toBe('1');
      expect(reconnected).toBe(1);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('rejects a different browser and never falls back to the provisioning resolver', async () => {
    const remote = await host();
    const replacement = await host();
    let provisioned = 0;
    const { handle } = await start({
      cdpEndpoint: () => { provisioned += 1; return remote.endpoint; },
      reconnectEndpoint: () => replacement.endpoint,
    });
    try {
      await handle.requireContext().browser()!.close();
      await expect(handle.observe({}, operation())).rejects.toThrow(/different browser/);
      await expect(handle.observe({}, operation())).rejects.toThrow(/different browser/);
      expect(provisioned).toBe(1);
      expect(replacement.proc.exitCode).toBeNull();
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
      await closeRemoteChrome(replacement);
    }
  }, 60_000);

  it('rejects a missing active target even when another tab has the same URL', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    try {
      const page = handle.requirePage();
      const other = await page.context().newPage();
      await other.goto(page.url());
      await page.close();
      await page.context().browser()!.close();
      await expect(handle.observe({}, operation())).rejects.toThrow(/original page no longer exists/);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('keeps a tab the app opened in the background across a reconnect', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const browser = fixtureOf(handle);
    await browser.evaluate(`void window.open(${JSON.stringify(`${app().url}/login`)}, '_blank')`);
    await expect.poll(() => browser.tabs().length).toBe(2);
    const [own, background] = browser.tabs();
    await handle.requireContext().browser()!.close();
    await handle.observe({}, operation());
    expect(browser.tabs()).toEqual([own, background]);
    expect(own!.isActive()).toBe(true);
    await background!.activate();
    expect(await browser.url()).toBe(`${app().url}/login`);
  }, 60_000);

  it('keeps each screen, its id, and the first one across a reconnect, and asks each tab for new evidence', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const browser = fixtureOf(handle);
    const on = (screenId: string): EngineCall => call({ screenId });
    await browser.evaluate(`void window.open(${JSON.stringify(`${app().url}/login`)}, '_blank')`);
    await expect.poll(async () => (await handle.screens.list(operation())).length).toBe(2);
    const blank = await handle.screens.open!(operation());
    const before = await handle.screens.list(operation());
    expect(before.map(({ focused, first }) => ({ focused, first }))).toEqual([
      { focused: true, first: true }, { focused: false, first: false }, { focused: false, first: false },
    ]);
    const popup = before[1]!;
    const [onFirst] = await handle.locate(heading, on(FIRST_SCREEN));
    const [onPopup] = await handle.locate(heading, on(popup.id));
    await handle.observe({}, on(popup.id));

    await handle.requireContext().browser()!.close();
    expect(await handle.screens.list(operation())).toEqual(before);
    await expect(handle.perform(onFirst!.ref, { kind: 'tap' }, on(FIRST_SCREEN))).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(handle.perform(onPopup!.ref, { kind: 'tap' }, on(popup.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
    // Evidence is each tab's own: observing the first tab says nothing of the popup.
    await handle.observe({}, on(FIRST_SCREEN));
    await handle.keyboard.press({ key: 'Tab' }, on(FIRST_SCREEN));
    await expect(handle.keyboard.press({ key: 'Tab' }, on(popup.id))).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, on(popup.id));
    await handle.keyboard.press({ key: 'Tab' }, on(popup.id));
    expect((await handle.locate(heading, on(popup.id))).length).toBeGreaterThan(0);
    expect((await handle.observe({}, on(blank.id))).location).toBe('about:blank');
    expect((await handle.screens.list(operation())).map((screen) => screen.focused)).toEqual([true, false, false]);
  }, 60_000);

  it('bounds a hung reconnect resolver and propagates cancellation to it', async () => {
    const remote = await host();
    let signal: AbortSignal | undefined;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: (abort) => { signal = abort; return new Promise<string>(() => undefined); },
    });
    try {
      await handle.requireContext().browser()!.close();
      await expect(handle.observe({}, operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(signal?.aborted).toBe(true);
    } finally {
      await handle.worker.dispose(cleanup());
      await closeRemoteChrome(remote);
    }
  }, 60_000);

  it('provisions a fresh browser for each context and refuses accidental reuse', async () => {
    const hosts: RemoteChrome[] = [];
    let provisioned = 0;
    let reuse = false;
    const { handle } = await start({
      cdpEndpoint: async () => {
        provisioned += 1;
        if (!reuse) hosts.push(await host());
        return hosts.at(-1)!.endpoint;
      },
      reconnectEndpoint: () => hosts.at(-1)!.endpoint,
    });
    const { worker } = handle;
    try {
      await handle.requirePage().evaluate(() => { localStorage.setItem('attempt', 'a1'); });
      await handle.dispose(cleanup());
      const { handle: next } = await openHandle(worker);
      await next.navigate({ url: `${app().url}/login` }, operation());
      expect(await next.requirePage().evaluate(() => localStorage.getItem('attempt'))).toBeNull();
      expect(provisioned).toBe(2);
      await next.dispose(cleanup());
      reuse = true;
      await expect(openHandle(worker)).rejects.toThrow(/reused a browser/);
    } finally {
      await worker.dispose(cleanup());
      await Promise.all(hosts.map(closeRemoteChrome));
    }
  }, 60_000);

  it('shares recovery between concurrent operations while a cancelled waiter dispatches nothing', async () => {
    const remote = await host();
    let resolveEndpoint!: (endpoint: string) => void;
    let notifyRequested!: () => void;
    const endpoint = new Promise<string>((resolve) => { resolveEndpoint = resolve; });
    const requested = new Promise<void>((resolve) => { notifyRequested = resolve; });
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => {
        reconnected += 1;
        notifyRequested();
        return endpoint;
      },
    });
    await handle.requireContext().browser()!.close();
    const first = handle.locate(heading, operation());
    await requested;
    const controller = new AbortController();
    const cancelled = handle.navigate({ url: `${app().url}/form` }, operation(10_000, controller.signal));
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
    resolveEndpoint(remote.endpoint);
    expect((await first)[0]?.name).toBe('Login');
    expect(handle.requirePage().url()).toBe(`${app().url}/login`);
    expect(reconnected).toBe(1);
  });

  it('counts reconnect time against the operation budget', async () => {
    const remote = await host();
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return remote.endpoint;
      },
    });
    await handle.requireContext().browser()!.close();
    await expect(fixtureOf(handle, 1_000).evaluate(async () => {
      document.body.dataset['started'] = 'true';
      await new Promise((resolve) => setTimeout(resolve, 800));
      return 'too late';
    })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(await handle.requirePage().getAttribute('body', 'data-started')).toBe('true');
  });
});
