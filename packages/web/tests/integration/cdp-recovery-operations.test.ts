/** Real CDP transport drops preserve only the dedicated persistent context, never a replacement. */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { interceptDocumentReads } from '../helpers/document-reads.ts';
import { decodePng } from '../helpers/png.ts';
import { cdpRecoveryFixture, heading, operation } from '../helpers/cdp-recovery.ts';

describe('CDP session recovery', () => {
  const { app, host, fixtureOf, start } = cdpRecoveryFixture();

  it('resumes video recording on the recovered page', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await handle.artifacts.startVideo!(operation());
    await handle.requirePage().screenshot();
    await handle.requireContext().browser()!.close();
    await handle.observe({}, operation());
    const page = handle.requirePage();
    await page.evaluate(() => { document.body.style.background = 'blue'; });
    await page.screenshot();
    // The first segment may be lost during disconnect; the new segment must finalize.
    await handle.artifacts.stopVideo!(operation()).catch((cause: unknown) => {
      expect(cause).toMatchObject({ code: 'ENGINE_FAILURE' });
    });
    const video = path.join(handle.dir, 'video-part2.webm');
    expect(existsSync(video)).toBe(true);
    expect(statSync(video).size).toBeGreaterThan(0);
  }, 60_000);

  it('recovers before arming a download waiter and runs its trigger once', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await handle.requirePage().evaluate(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['download kept']));
      link.download = 'kept.txt';
      link.id = 'download';
      link.textContent = 'Download';
      document.body.append(link);
    });
    await handle.requireContext().browser()!.close();
    let triggered = 0;
    const download = await fixtureOf(handle).waitForDownload(async () => {
      triggered += 1;
      await handle.requirePage().locator('#download').click();
    });
    expect(triggered).toBe(1);
    expect(readFileSync(download.path, 'utf8')).toBe('download kept');
    const failure = new Error('test trigger failed');
    await expect(fixtureOf(handle).waitForDownload(async () => { throw failure; })).rejects.toBe(failure);
  });

  it('allows direct test-code mouse input using current geometry while observation-derived taps stay stale', async () => {
    const remote = await host();
    let reconnected = 0;
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { reconnected += 1; return remote.endpoint; },
    });
    const original = handle.requirePage();
    await original.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'pointer-target';
      button.textContent = 'Count';
      button.style.cssText = 'position:fixed;left:20px;top:200px;width:120px;height:50px';
      button.addEventListener('click', () => {
        document.body.dataset['clicks'] = String(Number(document.body.dataset['clicks'] ?? 0) + 1);
      });
      document.addEventListener('wheel', (event) => {
        document.body.dataset['wheel'] = String(event.deltaY);
        event.preventDefault();
      }, { passive: false });
      document.body.append(button);
    });
    await handle.observe({}, operation());
    await original.locator('#pointer-target').evaluate((button) => { (button as HTMLElement).style.left = '260px'; });
    await original.context().browser()!.close();

    const fixture = fixtureOf(handle);
    const point = await fixture.evaluate(() => {
      const bounds = document.querySelector('#pointer-target')!.getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    });
    expect(point.x).toBe(320);
    expect(reconnected).toBe(1);
    await fixture.mouse.move(point.x, point.y);
    await fixture.mouse.down();
    await fixture.mouse.up();
    await fixture.mouse.wheel(0, 25);
    await expect.poll(() => fixture.evaluate(() => document.body.dataset['wheel'] ?? null)).toBe('25');
    expect(await fixture.evaluate(() => document.body.dataset['clicks'] ?? null)).toBe('1');

    await expect(handle.performAt(point, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, operation());
    await handle.performAt(point, { kind: 'tap' }, operation());
    expect(await fixture.evaluate(() => document.body.dataset['clicks'] ?? null)).toBe('2');
  });

  it('requires new evidence for focused engine keyboard input after recovery while direct test input remains available', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    const page = handle.requirePage();
    await page.evaluate(() => {
      const field = document.createElement('input');
      field.id = 'keyboard-target';
      field.value = 'original';
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') document.body.dataset['enters'] = String(Number(document.body.dataset['enters'] ?? 0) + 1);
      });
      document.body.append(field);
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });
    await handle.observe({}, operation());
    await page.context().browser()!.close();
    await expect(handle.keyboard.type({ text: 'replacement', replace: true }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(handle.keyboard.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    const fixture = fixtureOf(handle);
    const value = () => fixture.evaluate(() => (document.querySelector('#keyboard-target') as HTMLInputElement).value);
    expect(await value()).toBe('original');
    expect(await fixture.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('0');
    await fixture.keyboard.type(' direct');
    await fixture.keyboard.press('Enter');
    expect(await value()).toBe('original direct');
    expect(await fixture.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('1');
    await expect(handle.keyboard.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await handle.observe({}, operation());
    await handle.keyboard.type({ text: 'replacement', replace: true }, operation());
    await handle.keyboard.press({ key: 'Enter' }, operation());
    expect(await value()).toBe('replacement');
    expect(await fixture.evaluate(() => document.body.dataset['enters'] ?? '0')).toBe('2');
  });

  it('rejects an observation that finishes during recovery and still requires new evidence', async () => {
    const remote = await host();
    let resumePixels!: () => void;
    let cleanupStarted!: () => void;
    let pixelsStarted!: () => void;
    let pixelsFailed!: (cause: unknown) => void;
    let resolveEndpoint!: (endpoint: string) => void;
    let requested!: () => void;
    const pixelsPaused = new Promise<void>((resolve) => { resumePixels = resolve; });
    const cleanupReached = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    const pixelsReached = new Promise<void>((resolve, reject) => { pixelsStarted = resolve; pixelsFailed = reject; });
    const endpoint = new Promise<string>((resolve) => { resolveEndpoint = resolve; });
    const reconnectRequested = new Promise<void>((resolve) => { requested = resolve; });
    const { handle } = await start({
      cdpEndpoint: () => remote.endpoint,
      reconnectEndpoint: () => { requested(); return endpoint; },
    });
    const page = handle.requirePage();
    const stopReading = interceptDocumentReads(page, async (read) => {
      const jsHandle = await read();
      const dispose = jsHandle.dispose.bind(jsHandle);
      vi.spyOn(jsHandle, 'dispose').mockImplementation(async () => {
        await dispose();
        cleanupStarted();
      });
      return jsHandle;
    });
    const screenshot = page.screenshot.bind(page);
    const pixelSpy = vi.spyOn(page, 'screenshot').mockImplementation(async (...args) => {
      const pixels = await screenshot(...args).catch((cause: unknown) => { pixelsFailed(cause); throw cause; });
      pixelsStarted();
      await pixelsPaused;
      return pixels;
    });
    try {
      const oldObservation = handle.observe({ pixels: true }, operation()).catch((cause: unknown) => cause);
      await Promise.all([cleanupReached, pixelsReached]);
      await page.context().browser()!.close();
      const recovery = handle.locate(heading, operation());
      await reconnectRequested;
      resumePixels();
      expect(await oldObservation).toMatchObject({ code: 'NODE_STALE' });
      resolveEndpoint(remote.endpoint);
      await recovery;
      await expect(handle.performAt({ x: 20, y: 20 }, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
      await handle.observe({}, operation());
      await handle.performAt({ x: 20, y: 20 }, { kind: 'tap' }, operation());
    } finally {
      resumePixels();
      resolveEndpoint(remote.endpoint);
      stopReading();
      pixelSpy.mockRestore();
    }
  });

  it('masks password fields in light and closed shadow DOM before and after reconnect', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await handle.requirePage().evaluate(() => {
      // A polyfill that replaces the global must not hide the record the init script made.
      Reflect.set(globalThis, 'WeakMap', Map);
      document.body.innerHTML = '';
      document.body.style.background = 'blue';
      const field = document.createElement('input');
      field.type = 'password';
      field.value = 'private';
      field.style.cssText = 'position:fixed;left:20px;top:20px;width:180px;height:40px';
      document.body.append(field);
      const shadowHost = document.createElement('div');
      document.body.append(shadowHost);
      const root = shadowHost.attachShadow({ mode: 'closed' });
      const hiddenField = field.cloneNode(true) as HTMLInputElement;
      hiddenField.style.top = '80px';
      root.append(hiddenField);
    });
    for (const reconnect of [false, true]) {
      if (reconnect) await handle.requireContext().browser()!.close();
      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.maskedRegionCount).toBe(2);
      expect(snapshot.pixels).toBeDefined();
      const image = decodePng(snapshot.pixels!.data);
      expect(image.pixelAt(40, 40)).toEqual([0, 0, 0, 255]);
      expect(image.pixelAt(40, 100)).toEqual([0, 0, 0, 255]);
      expect(image.pixelAt(300, 160)).toEqual([0, 0, 255, 255]);
    }
  });

  it('refuses recovery when disconnected navigation lost the closed-root tracking hook', async () => {
    const remote = await host();
    const { handle } = await start({ cdpEndpoint: () => remote.endpoint, reconnectEndpoint: () => remote.endpoint });
    await handle.requireContext().browser()!.close();
    const hostControl = await chromium.connectOverCDP(remote.endpoint);
    try {
      const page = hostControl.contexts()[0]!.pages().find((candidate) => candidate.url().endsWith('/login'))!;
      await page.goto(`${app().url}/form`);
      const tracked = await page.evaluate(() => {
        const shadowHost = document.createElement('div');
        document.body.append(shadowHost);
        const root = shadowHost.attachShadow({ mode: 'closed' });
        root.innerHTML = '<input type="password" value="private">';
        return Object.prototype.hasOwnProperty.call(globalThis, Symbol.for('e2e.closedShadowRoots'));
      });
      expect(tracked).toBe(false);
      expect(await page.locator('body').count()).toBe(1);
    } finally {
      await hostControl.close();
    }
    await expect(handle.observe({ pixels: true }, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});
