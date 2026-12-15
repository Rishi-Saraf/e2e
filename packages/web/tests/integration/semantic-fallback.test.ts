import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { decodePng } from '../helpers/png.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import { interceptDocumentReads } from '../helpers/document-reads.ts';
import type { WebWorker } from '../../src/worker.ts';

/** Every semantic ref, including nested documents. */
function nodes(node: SemanticNode): SemanticNode[] {
  return [node, ...(node.children ?? []).flatMap(nodes)];
}

describe('masked fallback after a stalled semantic reader', () => {
  it('reserves capture time and takes fresh masked pixels', async () => {
    const engine = web({});
    let worker: WebWorker | undefined;
    let opened: OpenedHandle | undefined;
    let handle: PlaywrightSurface;
    const operation = call({ timeoutMs: 2_000, origin: 'agent' });
    try {
      ({ worker } = await startWorker(engine, { app: appAt(undefined) }));
      opened = await openHandle(worker);
      handle = opened.handle;
      await handle.navigate({ url: 'about:blank' }, operation);
      const page = surfaceOf(engine)!.page();
      await page.setContent('<style>input{position:absolute;left:20px;top:20px;width:100px;height:30px;border:0;padding:0;background:red}</style><input data-testid="password" type="password" value="private-value">');
      let stalled = false;
      interceptDocumentReads(page, (read) => stalled ? new Promise(() => undefined) : read());
      const old = await handle.observe({}, operation);
      const [password] = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'password', exact: true } } }, operation);
      expect(password).toBeDefined();
      await page.evaluate(() => { setTimeout(() => { document.body.style.background = 'blue'; }, 1_000); });
      stalled = true;
      try {
        const started = Date.now();
        const fallback = await handle.observe({ pixels: true, pixelFallback: true }, operation);
        expect(Date.now() - started).toBeGreaterThan(1_250);
        expect(Date.now() - started).toBeLessThan(operation.timeoutMs);
        expect(fallback.treeUnavailable).toBe(true);
        expect(fallback.root).toEqual({ ref: { id: old.root.ref.id, revision: '' } });
        expect(fallback.maskedRegionCount).toBeGreaterThanOrEqual(1);
        const image = decodePng(fallback.pixels!.data);
        expect(image.pixelAt(40, 30)).toEqual([0, 0, 0, 255]);
        expect(image.pixelAt(200, 100)).toEqual([0, 0, 255, 255]);
        await expect(handle.perform(password!.ref, { kind: 'tap' }, operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
      } finally {
        stalled = false;
      }
    } finally {
      await opened?.close();
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('keeps abandoned reader IDs distinct from new nodes, frames, and located refs', async () => {
    const engine = web({});
    let worker: WebWorker | undefined;
    let opened: OpenedHandle | undefined;
    let handle: PlaywrightSurface;
    const operation = call({ timeoutMs: 5_000, origin: 'agent' });
    try {
      ({ worker } = await startWorker(engine, { app: appAt(undefined) }));
      opened = await openHandle(worker);
      handle = opened.handle;
      await handle.navigate({ url: 'about:blank' }, operation);
      const page = surfaceOf(engine)!.page();
      await page.setContent('<button data-testid="a" onclick="document.body.dataset.clicked=\'A\'">Button A</button>');
      let pending: Promise<void> | undefined;
      interceptDocumentReads(page, async (read) => {
        const captured = await read();
        // The real reader stamped B already; only its protocol reply is delayed.
        await pending;
        return captured;
      });
      await handle.observe({}, operation);
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Button B';
        button.addEventListener('click', () => { document.body.dataset.clicked = 'B'; });
        document.body.append(button);
      });
      let release!: () => void;
      pending = new Promise<void>((resolve) => { release = resolve; });
      try {
        const fallback = await handle.observe({ pixelFallback: true }, { ...operation, timeoutMs: 2_000 });
        expect(fallback.treeUnavailable).toBe(true);
      } finally {
        release();
        pending = undefined;
      }
      const [located] = await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'a', exact: true } } }, operation);
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Button C';
        button.addEventListener('click', () => { document.body.dataset.clicked = 'C'; });
        document.body.prepend(button);
        const frame = document.createElement('iframe');
        frame.srcdoc = '<button onclick="document.body.dataset.clicked=\'D\'">Button D</button>';
        document.body.append(frame);
      });
      await page.frameLocator('iframe').getByRole('button', { name: 'Button D' }).waitFor();
      const fresh = await handle.observe({}, operation);
      const observed = nodes(fresh.root);
      const ids = observed.map((node) => node.ref.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(located).toBeDefined();
      expect(ids).not.toContain(located!.ref.id);
      for (const name of ['Button B', 'Button C', 'Button D']) {
        const target = observed.find((node) => node.name === name);
        expect(target, name).toBeDefined();
        await handle.perform(target!.ref, { kind: 'tap' }, operation);
        const clicked = name === 'Button D'
          ? await page.frameLocator('iframe').locator('body').getAttribute('data-clicked')
          : await page.locator('body').getAttribute('data-clicked');
        expect(clicked).toBe(name.slice(-1));
      }
    } finally {
      await opened?.close();
      await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });
});
