/**
 * A tab whose renderer crashed, on Chromium over CDP: calls on it fail at
 * once instead of waiting out their timeout (`ACTION_MAY_HAVE_COMMITTED` for
 * one whose input went out), and a navigation or a reload recovers it, as it
 * does in a browser.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, NodeRef } from '@e2e-dev/core/engine';
import { appAt, call, chromiumOf, driverOf, openHandle, startWorker, type AnyWorker, type Driver, type OpenedHandle } from '../helpers/harness.ts';

const PAGES: Readonly<Record<string, string>> = {
  '/analytics': '<!doctype html><title>Analytics</title><h1>Analytics</h1><button onclick="while (true) {}">Export everything</button>',
  '/tickets': '<!doctype html><title>Tickets</title><h1>Tickets</h1>',
};

/** The page's element of `role` named `name`. */
function byRole(role: string, name: string): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value: role, exact: true }, name: { kind: 'string', value: name, exact: true } },
  };
}

const CRASHED = { code: 'ENGINE_FAILURE', message: expect.stringContaining('the page crashed') };

describe('a crashed tab', () => {
  let server: Server;
  let origin: string;
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let browser: Driver;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PAGES[request.url ?? ''] ?? '<!doctype html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ({ worker } = await startWorker({}, { app: appAt(`${origin}/`) }));
  });

  afterAll(async () => {
    try {
      await worker?.dispose({ signal: AbortSignal.timeout(10_000) });
    } finally {
      server?.closeAllConnections();
      await new Promise((resolve) => server?.close(resolve));
    }
  });

  afterEach(async () => {
    await opened?.close();
  });

  /** Opens a handle on `path`. */
  async function open(path: string): Promise<void> {
    opened = await openHandle(worker);
    browser = driverOf(opened.handle, [], { action: 5_000, test: 10_000 });
    await browser.shown.navigate(path);
  }

  /** Crashes the shown tab's renderer and waits until the engine heard of it. */
  async function crash(): Promise<void> {
    const page = chromiumOf(opened.handle).target(undefined).page;
    const crashed = new Promise<void>((resolve) => page.onCrash(resolve));
    // The renderer dies before it answers.
    void page.session.send('Page.crash').catch(() => undefined);
    await crashed;
  }

  it('fails calls at once until a navigation or a reload recovers it', async () => {
    await open('/analytics');
    const [button] = await opened.handle.locate(byRole('button', 'Export everything'), call());
    await crash();
    await expect(browser.shown.evaluate(() => 1)).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.title()).rejects.toMatchObject(CRASHED);
    await expect(opened.handle.locate(byRole('heading', 'Analytics'), call())).rejects.toMatchObject(CRASHED);
    await expect(opened.handle.perform(button!.ref as NodeRef, { kind: 'tap' }, call())).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.keyboard.press('Tab')).rejects.toMatchObject(CRASHED);
    await expect(browser.shown.mouse.move(1, 1)).rejects.toMatchObject(CRASHED);

    await browser.shown.navigate('/tickets');
    expect(await opened.handle.locate(byRole('heading', 'Tickets'), call())).toHaveLength(1);

    await crash();
    await browser.shown.reload();
    expect(await opened.handle.locate(byRole('heading', 'Tickets'), call())).toHaveLength(1);
  });

  it('fails a tap whose click the renderer crashes in as one that may have reached the app', async () => {
    await open('/analytics');
    const [button] = await opened.handle.locate(byRole('button', 'Export everything'), call());
    const tap = opened.handle.perform(button!.ref as NodeRef, { kind: 'tap' }, call());
    // The click starts an endless script, so the tap waits for the renderer when it crashes.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await crash();
    await expect(tap).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringContaining('the page crashed') });
  });
});
