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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { web } from '../../src/engine.ts';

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
      await context.close();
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

  it('fails screen.navigate() and the history steps at the launch timeout', async () => {
    const context = await open(TIMEOUT_MS);
    try {
      await expect(context.screen.navigate('/other', { waitUntil: 'domcontentloaded' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      const started = Date.now();
      await expect(context.screen.navigate('/hangs')).rejects.toMatchObject({ category: 'test' });
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 2_000);

      const reloading = Date.now();
      await expect(context.screen.reload()).rejects.toBeInstanceOf(Error);
      expect(Date.now() - reloading).toBeLessThan(TIMEOUT_MS + 2_000);
    } finally {
      await context.close();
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
      await context.close();
    }
  });
});
