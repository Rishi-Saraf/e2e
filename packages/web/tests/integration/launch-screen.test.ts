/**
 * A web context `launch()` opened: `launch({ timeout })` bounds a navigation
 * as it bounds an action, and `screen.keyboard` takes Playwright's key names
 * and a character no US key types.
 */

import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { launch, prepare } from '@e2e-dev/core';
import { surfaceOf, web } from '../../src/engine.ts';

const TIMEOUT_MS = 1_500;

describe('a web context launch() opened', { timeout: 60_000 }, () => {
  let server: Server;
  let url = '';

  beforeAll(async () => {
    // A server that never answers `/hangs`, so a navigation that waits for `load` waits until its budget ends.
    server = createServer((request, response) => {
      if (request.url === '/hangs') return;
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (request.url === '/stalled') {
        response.end('<title>Ready</title><img src="/hangs">');
        return;
      }
      response.end('<!doctype html><title>Form</title><input aria-label="Name">');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const open = (timeout?: number) => launch(web(), { app: { url }, cwd: mkdtempSync(path.join(tmpdir(), 'e2e-web-launch-')), ...(timeout === undefined ? {} : { timeout }) });

  it.each(['clear', 'restore', 'failed restore'])('lists the current tabs while storage %s prepares a replacement context', async (change) => {
    await using context = await open();
    await context.app.open();
    const saved = await context.storage.get();
    const popup = await context.newScreen();
    const [first] = await context.screens();
    const browser = surfaceOf(context)!.context().browser()!;
    const create = browser.newContext.bind(browser);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(browser, 'newContext').mockImplementationOnce(async (options) => {
      entered();
      await resume;
      if (change === 'failed restore') throw new Error('context creation failed');
      return create(options);
    });
    const cleared = change === 'clear';
    const replacing = cleared ? context.storage.clear() : context.storage.set(saved);
    try {
      await Promise.race([started, replacing]);
      expect(spy).toHaveBeenCalledOnce();
      const listing = context.screens();
      await expect(listing).resolves.toHaveLength(cleared ? 0 : 2);
      if (!cleared) {
        const listed = await listing;
        expect(listed[0]).toBe(first);
        expect(listed[1]).toBe(popup);
      }
      expect(await context.screen.isClosed()).toBe(cleared);
      expect(await popup.isClosed()).toBe(cleared);
    } finally {
      release();
      spy.mockRestore();
      if (change === 'failed restore') await expect(replacing).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      else await replacing;
    }
    const after = await context.screens();
    if (change === 'failed restore') {
      expect(after[0]).toBe(first);
      expect(after[1]).toBe(popup);
    } else expect(after).toEqual([]);
  });

  it('treats screens as closed when the local browser closed before the listing', async () => {
    await using context = await open(TIMEOUT_MS);
    await context.app.open();
    const popup = await context.newScreen();
    await surfaceOf(context)!.context().browser()!.close();
    await expect(context.screens()).resolves.toEqual([]);
    expect(await context.screen.isClosed()).toBe(true);
    expect(await popup.isClosed()).toBe(true);
    await popup.close();
    await context.screen.close();
  });

  it.each(['tab', 'browser'])('distinguishes a closed tab from a lost browser when the %s closes during listing', async (closed) => {
    await using context = await open(TIMEOUT_MS);
    await context.app.open();
    const [primary] = await context.screens();
    await context.newScreen();
    const page = surfaceOf(context)!.context().pages()[1]!;
    const title = page.title.bind(page);
    vi.spyOn(page, 'title').mockImplementationOnce(async () => {
      if (closed === 'tab') await page.close();
      else await page.context().browser()!.close();
      return title();
    });
    if (closed === 'browser') {
      await expect(context.screens()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    } else {
      const listed = await context.screens();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toBe(primary);
    }
  });

  it('shares a browser while keeping viewport, locale and time zone local to each launch', async () => {
    const defaults = { locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1024, height: 768 } };
    const options = { locale: 'pl-PL', timezoneId: 'Europe/Warsaw', viewport: { width: 390, height: 844 } };
    const engine = web(defaults);
    await using prepared = prepare(engine, { app: { url } });
    await using alice = await launch(prepared, { name: 'alice', overrides: options });
    await expect(launch(prepared, { overrides: { locale: '!!' } })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('web launch overrides'),
    });
    await using bob = await launch(prepared, { name: 'bob' });
    await Promise.all([alice.app.open(), bob.app.open()]);
    const profile = () => ({
      viewport: { width: innerWidth, height: innerHeight },
      locale: navigator.language,
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(await alice.screen.evaluate(profile)).toEqual(options);
    expect(() => surfaceOf(engine)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('surfaceOf(context)') }));
    expect(surfaceOf({ ...engine, name: 'mobile' })).toBeUndefined();
    expect(surfaceOf(prepared)).toBeUndefined();
    const aliceSurface = surfaceOf(alice)!;
    const browser = aliceSurface.context().browser();
    await alice.dispose();
    expect(() => aliceSurface.context()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => surfaceOf(alice)!.page()).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(surfaceOf(bob)!.context().browser()).toBe(browser);
    expect(await bob.screen.evaluate(profile)).toEqual(defaults);
  });

  it('redacts configured secrets in override validation errors', async () => {
    const token = 'not_a_locale_12345';
    const client = launch(web(), { app: { url }, secrets: { TOKEN: token }, overrides: { locale: token } });
    await expect(client).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining(token) });
  });

  it.each([true, false])('closes only the dedicated browser with its client (dedicatedProcess default %s)', async (dedicatedProcess) => {
    await using prepared = prepare(web({ dedicatedProcess }), { app: { url } });
    await using first = await launch(prepared);
    await using second = await launch(prepared, { overrides: { dedicatedProcess: !dedicatedProcess } });
    const [privateClient, sharedClient] = dedicatedProcess ? [first, second] : [second, first];
    const browser = surfaceOf(privateClient)!.context().browser()!;
    const shared = surfaceOf(sharedClient)!.context().browser()!;
    expect(browser).not.toBe(shared);
    await privateClient.dispose();
    expect(browser.isConnected()).toBe(false);
    await sharedClient.dispose();
    expect(shared.isConnected()).toBe(true);
  });

  it('distinguishes a closed app from a closed popup when reading the title or URL', async () => {
    await using context = await open();
    await context.app.open();
    const popup = await context.newScreen();
    await context.app.close();
    await expect(popup.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    await context.app.open();
    await expect(popup.title()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(popup.url()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('retries the app URL after a failed first navigation and respects an explicit blank page', async () => {
    const context = await open();
    try {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await expect(context.app.open()).rejects.toMatchObject({ code: 'APP_UNREACHABLE' });
      await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect(await context.screens()).toHaveLength(0);
      await new Promise<void>((resolve) => server.listen(Number(new URL(url).port), '127.0.0.1', resolve));
      await context.app.open();
      expect(await context.screen.url()).toBe(`${url}/`);
      await context.app.close();
      await context.screen.navigate('about:blank');
      await context.app.open();
      expect(await context.screen.url()).toBe('about:blank');
    } finally {
      await context.dispose();
    }
  });

  it('opens and navigates past a stalled image and hides unrecognized key text', async () => {
    await using context = await launch(web(), { app: { url: `${url}/stalled` } });
    await context.app.open({ timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    await context.screen.navigate('/stalled', { timeout: 5_000 });
    expect(await context.screen.title()).toBe('Ready');
    const failure = context.screen.keyboard.press('Hunter22');
    await expect(failure).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.not.stringContaining('Hunter22') });
    await expect(failure).rejects.not.toHaveProperty('cause');
  });

  it('keeps the original screen extension pointed at the new first tab after restart', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/before');
    const [original] = await context.screens();
    expect(await screen.url()).toBe(`${url}/before`);
    await context.app.open({ restart: true });
    expect(await original!.isClosed()).toBe(true);
    expect(await screen.isClosed()).toBe(false);
    expect(await screen.url()).toBe(`${url}/`);
    expect(await screen.evaluate(() => location.pathname)).toBe('/');
  });

  it('waits for the requested load event and leaves the first screen on its own tab', async () => {
    await using context = await open();
    const { screen } = context;
    await screen.navigate('/stalled', { waitUntil: 'domcontentloaded' });
    await expect(screen.navigate('/stalled', { waitUntil: 'load', timeout: 500 })).rejects.toMatchObject({ category: 'test' });
    await screen.navigate('/', { waitUntil: 'networkidle' });
    const popup = await context.waitForScreen(async () => { await screen.evaluate(() => { window.open('/popup'); return null; }); });
    expect(await popup.isActive()).toBe(false);
    await popup.activate();
    expect(await popup.isActive()).toBe(true);
    expect(await screen.url()).toBe(`${url}/`);
    await popup.close();
    expect(await screen.isActive()).toBe(true);
    await expect(context.waitForScreen(async () => {}, { timeout: 100 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails screen.navigate() and the history steps at the launch timeout', async () => {
    const context = await open(TIMEOUT_MS);
    try {
      await context.screen.navigate('/other', { waitUntil: 'load' });
      await expect(context.screen.navigate('/other', { waitUntil: 'invalid' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      const started = Date.now();
      await expect(context.screen.navigate('/hangs')).rejects.toMatchObject({ category: 'test' });
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 2_000);

      const reloading = Date.now();
      await expect(context.screen.reload()).rejects.toBeInstanceOf(Error);
      expect(Date.now() - reloading).toBeLessThan(TIMEOUT_MS + 2_000);
    } finally {
      await context.dispose();
    }
  });

  it('presses Playwright key names and a character off the US layout on screen.keyboard', async () => {
    const context = await open();
    try {
      await context.screen.navigate('/');
      await context.screen.getByRole('textbox', { name: 'Name' }).tap();
      await context.screen.keyboard.press('ł');
      await context.screen.keyboard.press('Digit5');
      await context.screen.keyboard.press('Shift+KeyA');
      expect(await context.screen.evaluate(() => document.querySelector('input')!.value)).toBe('ł5A');
    } finally {
      await context.dispose();
    }
  });
});
