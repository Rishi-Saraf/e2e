/** Local video recording across navigation, restart and reset through the web engine. */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import type { SemanticNode, VideoFile, VideoSegment } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { selectorNode } from '../../src/locators.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';
import { lifecycleApp, byRole, operation, withHandle, walk } from '../helpers/lifecycle.ts';

/** The segments as files: a local recording never links, so a link here is a failure. */
function videoFiles(segments: readonly VideoSegment[]): VideoFile[] {
  return segments.map((segment) => {
    if (!('data' in segment)) throw new Error(`expected a video file, got a link to ${segment.url}`);
    return segment;
  });
}

/**
 * Decodes a recording inside the page and reads its last frame: the frame's
 * size, how much of it is the grey a screencast pads a smaller frame with,
 * and how much of it is content.
 */
async function lastFrame(
  page: Page,
  webm: Buffer,
): Promise<{ width: number; height: number; padded: number; inked: number }> {
  return page.evaluate(async (bytes) => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/webm' }));
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadedmetadata', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('the recording did not decode')), { once: true });
    });
    await video.play();
    await new Promise<void>((resolve) => {
      video.addEventListener('ended', () => resolve(), { once: true });
      setTimeout(resolve, 5_000);
    });
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(video, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let padded = 0;
    let inked = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      if (r === g && g === b && r > 120 && r < 136) padded += 1;
      else if (r < 200 || g < 200 || b < 200) inked += 1;
    }
    const total = data.length / 4;
    return { width: canvas.width, height: canvas.height, padded: padded / total, inked: inked / total };
  }, [...webm]);
}

/**
 * Watches the frames the engine's screencast delivers, so a test can hold a
 * video segment open until it received a painted one: Playwright writes a
 * white frame for a segment stopped before its first frame arrived.
 */
function watchPaint() {
  const painted = new WeakSet<Page>();
  const restores: (() => void)[] = [];
  const watchPage = (page: Page): void => {
    const start = page.screencast.start.bind(page.screencast);
    const spy = vi.spyOn(page.screencast, 'start').mockImplementation((options) => start({
      ...options,
      onFrame: async (frame) => {
        const hasPaint = await page.evaluate(async (bytes) => {
          const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext('2d')!;
          context.drawImage(bitmap, 0, 0);
          bitmap.close();
          const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
          for (let index = 0; index < data.length; index += 4) {
            if (data[index]! < 200 || data[index + 1]! < 200 || data[index + 2]! < 200) return true;
          }
          return false;
        }, [...frame.data]).catch(() => false);
        if (hasPaint) painted.add(page);
        await options?.onFrame?.(frame);
      },
    }));
    restores.push(() => spy.mockRestore());
  };
  return {
    /** Observes the context's pages, including those it opens later, before their recording starts. */
    watchContext(context: BrowserContext): void {
      context.on('page', watchPage);
      for (const page of context.pages()) watchPage(page);
    },
    /** Waits for a painted frame delivered after this call, so a page that painted for an earlier segment cannot pass for this one. */
    async settle(page: Page): Promise<void> {
      painted.delete(page);
      // A static page may not repaint after navigation overtakes its first screencast frame.
      await page.screenshot();
      await expect.poll(() => painted.has(page), { timeout: 5_000, message: 'the recorder received a painted frame' }).toBe(true);
    },
    /** Removes every observer, so none reaches the next test. */
    restore(): void {
      while (restores.length > 0) restores.pop()!();
    },
  };
}

describe('web engine lifecycle', () => {
  const app = lifecycleApp();

  it('records a video per page at the viewport size: a restart and a state reset each continue in a new segment', async () => {
    const engine = web();
    const nodesOf = (snapshot: { root: SemanticNode }) => [...walk(snapshot.root)];
    const paint = watchPaint();
    const restores: (() => void)[] = [];
    try {
      await withHandle(engine, app(), async (handle) => {
        await handle.navigate({ url: `${app().url}/form` }, operation());
        const context = surfaceOf(engine)!.context();
        paint.watchContext(context);
        const browser = context.browser()!;
        const newContext = browser.newContext.bind(browser);
        const contextSpy = vi.spyOn(browser, 'newContext').mockImplementation(async (options) => {
          const next = await newContext(options);
          paint.watchContext(next);
          return next;
        });
        restores.push(() => contextSpy.mockRestore());
        await handle.artifacts.startVideo!(operation());
        const page = surfaceOf(engine)!.page();
        const viewport = page.viewportSize()!;
        // Observations, actions, and captures run as they would without a recording.
        const observed = nodesOf(await handle.observe({ pixels: true }, operation()));
        const textbox = observed.find((node) => node.role === 'textbox' && node.name === 'First');
        await handle.perform(textbox!.ref, { kind: 'fill', value: 'recorded', sensitive: false }, operation());
        await handle.artifacts.screenshot({}, operation());
        await paint.settle(surfaceOf(engine)!.page());
        // A restart opens a new page and the recording continues in a second segment.
        await handle.openApp({ restart: true }, operation());
        expect(surfaceOf(engine)!.page()).not.toBe(page);
        expect(surfaceOf(engine)!.page().url()).toBe(`${app().url}/`);
        await handle.navigate({ url: `${app().url}/form` }, operation());
        await paint.settle(surfaceOf(engine)!.page());
        // A state reset recreates the context; the recording continues in a third.
        await handle.reset(operation());
        expect(surfaceOf(engine)!.context().pages()).toHaveLength(0);
        await handle.navigate({ url: `${app().url}/` }, operation());
        await paint.settle(surfaceOf(engine)!.page());
        const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
        // Each segment's file stays in the handle's directory until it is disposed, for the blob to read.
        expect(['video.webm', 'video-part2.webm', 'video-part3.webm'].map((name) => existsSync(path.join(handle.dir, name)))).toEqual([true, true, true]);
        expect(segments).toHaveLength(3);
        const viewer = surfaceOf(engine)!.page();
        for (const [index, segment] of segments.entries()) {
          const label = `segment ${String(index + 1)}`;
          expect(segment.data.type).toBe('video/webm');
          expect(segment.data.size).toBeGreaterThan(0);
          const webm = Buffer.from(await segment.data.arrayBuffer());
          // Every WebM file opens with the EBML magic.
          expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
          expect(Number.isNaN(Date.parse(segment.startedAt))).toBe(false);
          // Every segment shows the page at the handle's viewport size: no
          // grey padding from a screencast another client sized smaller, and
          // some ink, so the page painted into it.
          const frame = await lastFrame(viewer, webm);
          expect({ width: frame.width, height: frame.height }, label).toEqual(viewport);
          expect(frame.padded, `${label} padded`).toBeLessThan(0.01);
          expect(frame.inked, `${label} inked`).toBeGreaterThan(0.0005);
        }
      });
    } finally {
      for (const restore of restores) restore();
      paint.restore();
    }
  });

  it('records a video started mid-test at the viewport size, each time it starts', async () => {
    const engine = web();
    const paint = watchPaint();
    try {
      await withHandle(engine, app(), async (handle) => {
        // A host that records on demand, after the page is open.
        await handle.navigate({ url: `${app().url}/` }, operation());
        paint.watchContext(surfaceOf(engine)!.context());
        const viewer = surfaceOf(engine)!.page();
        const viewport = viewer.viewportSize()!;
        const segments: VideoFile[] = [];
        for (const url of [`${app().url}/form`, `${app().url}/`]) {
          await handle.artifacts.startVideo!(operation());
          await handle.navigate({ url }, operation());
          await paint.settle(viewer);
          segments.push(...videoFiles(await handle.artifacts.stopVideo!(operation())));
        }
        expect(['video.webm', 'video-part2.webm'].map((name) => existsSync(path.join(handle.dir, name)))).toEqual([true, true]);
        expect(segments).toHaveLength(2);
        for (const [index, segment] of segments.entries()) {
          const label = `segment ${String(index + 1)}`;
          const frame = await lastFrame(viewer, Buffer.from(await segment.data.arrayBuffer()));
          expect({ width: frame.width, height: frame.height }, label).toEqual(viewport);
          expect(frame.padded, `${label} padded`).toBeLessThan(0.01);
          expect(frame.inked, `${label} inked`).toBeGreaterThan(0.0005);
        }
      });
    } finally {
      paint.restore();
    }
  });

  it('rejects a video that cannot start and leaves the session working', async () => {
    const engine = web();
    await withHandle(engine, app(), async (handle) => {
      await handle.navigate({ url: `${app().url}/` }, operation());
      const page = surfaceOf(engine)!.page();
      const spy = vi.spyOn(page.screencast, 'start').mockRejectedValueOnce(new Error('screencast unavailable'));
      try {
        await expect(handle.artifacts.startVideo!(operation())).rejects.toThrow('screencast unavailable');
      } finally {
        spy.mockRestore();
      }
      await handle.navigate({ url: `${app().url}/form` }, operation());
      expect(surfaceOf(engine)!.page().url()).toBe(`${app().url}/form`);
    });
  });

  it('waits for a navigation to attach video to the first page', async () => {
    const engine = web();
    await withHandle(engine, app(), async (handle) => {
      await handle.artifacts.startVideo!(operation());
      expect(surfaceOf(engine)!.context().pages()).toHaveLength(0);
      await handle.navigate({ url: `${app().url}/` }, operation());
      const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
      const file = path.join(handle.dir, 'video.webm');
      expect(segments).toHaveLength(1);
      expect(segments[0]!.data.size).toBe(statSync(file).size);
      expect(statSync(file).size).toBeGreaterThan(0);
    });
  });

  it('masks secure fields in artifact screenshots', async () => {
    const engine = web();
    await withHandle(engine, app(), async (handle) => {
      await handle.navigate({ url: `${app().url}/login` }, operation());
      const nodes = await handle.locate(byRole('textbox'), operation());
      const user = nodes.find((node) => node.name === 'User');
      expect(user?.rect).toBeDefined();
      const [password] = await handle.locate(selectorNode('input[type=password]'), operation());
      expect(password?.rect).toBeDefined();
      await handle.perform(password!.ref, { kind: 'fill', value: 'hunter2', sensitive: true }, operation());

      const image = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
      const centre = (rect: NonNullable<SemanticNode['rect']>) =>
        [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)] as const;
      const [px, py] = centre(password!.rect!);
      const [ux, uy] = centre(user!.rect!);
      // The password field is covered by the opaque mask; the plain field is not.
      expect(image.pixelAt(px, py).slice(0, 3)).toEqual([0, 0, 0]);
      expect(image.pixelAt(ux, uy).slice(0, 3)).toEqual([255, 255, 255]);
    });
  });
});
