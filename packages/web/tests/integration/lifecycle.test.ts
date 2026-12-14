/** Browser and handle lifecycle, storage and teardown through the web engine. */

import { describe, expect, it, vi } from 'vitest';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { openHandle } from '../helpers/harness.ts';
import { lifecycleApp, byRole, cleanup, openHome, operation, sharedHandles, startOn, withHandle, walk } from '../helpers/lifecycle.ts';

describe('web engine lifecycle', () => {
  const app = lifecycleApp();

  it('opens handles that declare the full deterministic tier', async () => {
    const engine = web();
    expect(engine.name).toBe('web');
    await withHandle(engine, app(), async (handle) => {
      const { actions, pointerActions } = handle;
      const members = ['back', 'closeApp', 'flush', 'info', 'locate', 'measureViewportIntersection', 'navigate', 'observe', 'perform', 'performAt', 'openApp', 'reset', 'resize'] as const;
      expect(members.filter((member) => typeof handle[member] !== 'function')).toEqual([]);
      const hooks = (group: object | undefined) => Object.entries(group ?? {}).filter(([, value]) => typeof value === 'function').map(([name]) => name).toSorted();
      expect(hooks(handle.artifacts)).toEqual(['screenshot', 'startVideo', 'stopVideo']);
      expect(hooks(handle.keyboard)).toEqual(['press', 'type']);
      expect(hooks(handle.screens)).toEqual(['close', 'focus', 'list', 'open']);
      expect(hooks(handle.storage)).toEqual(['get', 'set']);
      expect(actions?.modifiers).toBe(true);
      expect(pointerActions?.kinds).toEqual(['tap', 'doubleTap', 'secondaryTap', 'longPress', 'hover', 'dragTo', 'swipe', 'swipeTo']);
    });
  });

  it('serves consecutive handles from one browser and survives a handle close', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    try {
      const first = await openHandle(worker);
      expect(await openHome(engine, first.handle, app())).toBe('Home');
      expect((await first.handle.observe({}, operation())).location).toBe(`${app().url}/`);
      const browser = surfaceOf(first.handle)!.context().browser();
      await first.close();
      // The next handle reuses the worker's browser process, not a new launch.
      const second = await openHandle(worker);
      try {
        expect(await openHome(engine, second.handle, app())).toBe('Home');
        expect(surfaceOf(second.handle)!.context().browser()).toBe(browser);
      } finally {
        await second.close();
      }
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('starts a fresh worker after dispose and stays idempotent', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    const opened = await openHandle(worker);
    await openHome(engine, opened.handle, app());
    await opened.close();
    await opened.close();
    await worker.dispose(cleanup());
    await worker.dispose(cleanup());

    await withHandle(engine, app(), async (handle) => {
      expect(await openHome(engine, handle, app())).toBe('Home');
    });
  });

  describe('on one shared browser, a fresh handle per test', () => {
    const { engine, inHandle } = sharedHandles(app);

    it('reports an unopened page as INVALID_STATE, never as a missing node', async () => {
      await inHandle(async (handle) => {
        await expect(handle.observe({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
      });
    });

    it('cancels an in-flight operation when its signal aborts instead of waiting out Playwright', async () => {
      await inHandle(async (handle) => {
        const controller = new AbortController();
        const started = Date.now();
        const pending = handle.navigate({ url: `${app().url}/slow` }, operation(controller.signal));
        setTimeout(() => controller.abort(), 100);
        await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
        expect(Date.now() - started).toBeLessThan(3_000);
      });
    });

    it('round-trips persisted state through storage get and set, and reset drops it', async () => {
      await inHandle(async (handle) => {
        const token = async (): Promise<string> => {
          const [heading] = await handle.locate(byRole('heading'), operation());
          return heading?.name ?? '';
        };
        await handle.navigate({ url: `${app().url}/state?set=abc` }, operation());
        expect(await token()).toBe('abc');
        const state = await handle.storage!.get(operation());
        expect(state.data.type).toBe('application/json');
        expect(JSON.parse(await state.data.text())).toMatchObject({ format: 'playwright-storage-state', version: 1 });

        await handle.reset(operation());
        await handle.navigate({ url: `${app().url}/state` }, operation());
        expect(await token()).toBe('none');

        await handle.storage!.set(state, operation());
        await handle.navigate({ url: `${app().url}/state` }, operation());
        expect(await token()).toBe('abc');

        // A restart keeps the persisted state and opens the app URL.
        await handle.openApp({ restart: true }, operation());
        expect((await handle.observe({}, operation())).location).toBe(`${app().url}/`);
        await handle.navigate({ url: `${app().url}/state` }, operation());
        expect(await token()).toBe('abc');

        await expect(
          handle.storage!.set({ data: new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state: '/etc/passwd' })]) }, operation()),
        ).rejects.toMatchObject({ code: 'SESSION_INVALID' });
        await expect(handle.storage!.set({ data: new Blob(['not json']) }, operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
      });
    });

    it('refuses a malformed cookie, origin, or IndexedDB database before it replaces the live context', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/state?set=kept` }, operation());
        const malformed = (state: object) => ({ data: new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state })]) });
        for (const state of [
          { cookies: [null], origins: [] },
          { cookies: [{ name: 'a', value: 'b', domain: 'localhost' }], origins: [] },
          { cookies: [], origins: [{ origin: 'http://localhost', localStorage: [null] }] },
          { cookies: [], origins: [{ origin: 'https://example.com', localStorage: [], indexedDB: [{}] }] },
          { cookies: [], origins: [{ origin: 'https://example.com', localStorage: [], indexedDB: [{ name: 'db', version: 1, stores: [{ name: 's', autoIncrement: false, records: [null], indexes: [] }] }] }] },
        ]) {
          await expect(handle.storage!.set(malformed(state), operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
        }
        // The refused write left the context as it was: its storage still reads, and the app still shows what it set.
        expect(JSON.parse(await (await handle.storage!.get(operation())).data.text())).toMatchObject({ format: 'playwright-storage-state', version: 1 });
        await handle.navigate({ url: `${app().url}/state` }, operation());
        const [heading] = await handle.locate(byRole('heading'), operation());
        expect(heading?.name).toBe('kept');
      });
    });

    it('keeps the live page, cookies and storage when Chromium rejects a restore', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/state?set=kept` }, operation());
        const page = surfaceOf(engine)!.page();
        await page.evaluate(() => {
          document.cookie = 'user=alice';
          sessionStorage.setItem('draft', 'unsaved');
        });
        const saved = await handle.storage!.get(operation());
        const origin = { origin: app().url, localStorage: [] };
        const cookie = { name: 'user', value: 'private-value', domain: 'localhost', path: '/' };
        for (const state of [
          { cookies: [], origins: [{ ...origin, indexedDB: [{ name: 'private-value', version: 0, stores: [] }] }] },
          { cookies: [], origins: [{ ...origin, opfs: [{}] }] },
          { cookies: [{ ...cookie, expires: -5 }], origins: [] },
          { cookies: [cookie], origins: [{ origin: 'invalid-private-value', localStorage: [] }] },
        ]) {
          const data = new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state })]);
          const restore = handle.storage!.set({ data }, operation());
          await expect(restore).rejects.toMatchObject({
            name: 'ConfigurationError', code: 'SESSION_INVALID', message: expect.not.stringContaining('private-value'),
          });
          await expect(restore).rejects.not.toHaveProperty('cause');
          expect(surfaceOf(engine)!.page()).toBe(page);
          expect(await page.evaluate(() => [document.cookie, localStorage.getItem('token'), sessionStorage.getItem('draft')]))
            .toEqual(['user=alice', 'kept', 'unsaved']);
          expect(await (await handle.storage!.get(operation())).data.text()).toBe(await saved.data.text());
          expect(page.context().browser()!.contexts()).toEqual([page.context()]);
        }
        await handle.storage!.set(saved, operation());
        expect(page.isClosed()).toBe(true);
      });
    });

    it('keeps the page usable when the provider refuses a second context and still allows reset', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/state?set=kept` }, operation());
        const page = surfaceOf(engine)!.page();
        const browser = page.context().browser()!;
        const open = browser.newContext.bind(browser);
        const limited = vi.spyOn(browser, 'newContext').mockImplementation(async (options) => {
          if (browser.contexts().length > 0) throw new Error('context limit');
          return open(options);
        });
        try {
          const saved = await handle.storage!.get(operation());
          await expect(handle.storage!.set(saved, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
          expect(surfaceOf(engine)!.page()).toBe(page);
          expect(await page.evaluate(() => localStorage.getItem('token'))).toBe('kept');
          await handle.reset(operation());
          expect(page.isClosed()).toBe(true);
        } finally {
          limited.mockRestore();
        }
      });
    });
  });

  it('opens a second handle beside a running one and keeps the first intact', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    try {
      const first = await openHandle(worker);
      await first.handle.navigate({ url: `${app().url}/form` }, operation());
      const second = await openHandle(worker);
      expect(surfaceOf(second.handle)!.context()).not.toBe(surfaceOf(first.handle)!.context());
      expect(await openHome(engine, second.handle, app())).toBe('Home');
      await second.close();
      expect((await first.handle.observe({}, operation())).location).toBe(`${app().url}/form`);
      await first.close();
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('reports a page\'s events and a dialog no step took to the handle it happened on, the dialog once, at flush', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    try {
      const first = await openHandle(worker);
      const second = await openHandle(worker);
      await openHome(engine, first.handle, app());
      await openHome(engine, second.handle, app());
      await surfaceOf(first.handle)!.page().evaluate(() => {
        console.warn('from the first');
        setTimeout(() => alert('nobody handles this'), 0);
      });
      await expect.poll(async () => {
        await first.handle.flush(operation());
        return first.errors.length;
      }, { timeout: 5_000 }).toBe(1);
      expect(first.errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: 'unhandled alert dialog: nobody handles this' })]);
      expect(first.events).toContainEqual({ type: 'console', level: 'warning', text: 'from the first' });
      // Reported once: neither the next flush nor the next step sees it again.
      await first.handle.flush(operation());
      expect(first.errors).toHaveLength(1);
      expect(await openHome(engine, first.handle, app())).toBe('Home');
      await second.handle.flush(operation());
      expect(second.errors).toEqual([]);
      expect(second.events.filter((event) => event.type === 'console')).toEqual([]);
      await second.close();
      await first.close();
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('treats a second dispose of a handle or a worker, and a worker disposed with a handle open, as no-ops', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    const unused = await openHandle(worker);
    await expect(unused.close()).resolves.toBeUndefined();
    await expect(unused.close()).resolves.toBeUndefined();
    const open = await openHandle(worker);
    expect(await openHome(engine, open.handle, app())).toBe('Home');
    await expect(worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(open.close()).resolves.toBeUndefined();
  });

  it('stops waiting on a handle dispose once its budget is aborted, and recovers on the next handle', async () => {
    const engine = web();
    const worker = await startOn(engine, app());
    try {
      const first = await openHandle(worker);
      expect(await openHome(engine, first.handle, app())).toBe('Home');
      await expect(first.handle.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
      const second = await openHandle(worker);
      try {
        expect(await openHome(engine, second.handle, app())).toBe('Home');
      } finally {
        await second.close();
      }
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('reports the configured test-id attribute as testId, on observed and located nodes alike', async () => {
    const engine = web({ testIdAttribute: 'data-qa' });
    const byTestId = (value: string): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
    });
    await withHandle(engine, app(), async (handle) => {
      await handle.navigate({ url: `${app().url}/` }, operation());
      await surfaceOf(engine)!.page().setContent(
        '<button data-qa="go">Go</button><button data-testid="stop">Stop</button>',
      );
      const observed = [...walk((await handle.observe({}, operation())).root)];
      const go = observed.find((node) => node.name === 'Go');
      const stop = observed.find((node) => node.name === 'Stop');
      expect(go?.testId).toBe('go');
      expect(stop?.testId).toBeUndefined();
      // The tree carries the id as a field, not as an attribute.
      expect(go?.attributes?.['data-qa']).toBeUndefined();

      const located = await handle.locate(byTestId('go'), operation());
      expect(located.map((node) => node.testId)).toEqual(['go']);
      expect(await handle.locate(byTestId('stop'), operation())).toEqual([]);
    });
  });
});
