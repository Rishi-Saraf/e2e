import { Session } from 'node:inspector/promises';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { WindowScreen } from '@e2e-dev/core/lib/types';
import type { TestWindowContext } from '../../src/types/context.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';

/** Collect after the job that created the weak references finishes. */
async function collect(): Promise<void> {
  // WeakRef keeps its target alive until the end of the current job.
  await setImmediate();
  const session = new Session();
  session.connect();
  try {
    await session.post('HeapProfiler.collectGarbage');
  } finally {
    session.disconnect();
  }
}

it('releases discarded screens without changing the identity of a screen the caller keeps', async () => {
  let builds = 0;
  const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = gate();
  const resume = gate();
  let delayed = false;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const listing = await hooks.list(call);
        if (delayed) {
          delayed = false;
          started.open();
          await resume.promise;
        }
        return listing;
      },
    };
  };
  const { fixtures, session: engineSession } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  /** An engine can expose state it builds once per open screen. */
  const mainSerial = async () => ((await context.screens({ title: 'Main' }))[0] as WindowScreen & { serial: number }).serial;
  const serial = await mainSerial();
  const held = await context.newScreen();
  const stale = await context.newScreen();
  await stale.close();

  /** Keep the last tab out of the async frame that runs garbage collection. */
  const closeTab = async (): Promise<WeakRef<WindowScreen>> => {
    const tab = await context.newScreen();
    await tab.close();
    return new WeakRef(tab);
  };
  const discarded: WeakRef<WindowScreen>[] = [];
  for (let i = 0; i < 10; i++) discarded.push(await closeTab());
  windows.add('Popup');
  discarded.push(new WeakRef(await context.waitForScreen({ title: 'Popup' })));
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
  await context.screens();
  discarded.push(await closeTab());

  /** The agent closes by index without accessing the window wrapper. */
  const closeByIndex = async (): Promise<WeakRef<WindowScreen>> => {
    const tab = await context.newScreen();
    delayed = true;
    const pending = context.screens();
    await started.promise;
    try {
      await engineSession.app.closeTab(2, { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'agent' });
    } finally {
      resume.open();
    }
    expect((await pending)[2]).toBe(tab);
    return new WeakRef(tab);
  };
  discarded.push(await closeByIndex());

  await collect();
  expect(await mainSerial()).toBe(serial);
  windows.add('Other');
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup').toReversed());
  expect((await context.screens())[2]).toBe(held);
  expect(await stale.isClosed()).toBe(true);
  await expect(stale.title()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  expect(discarded.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
});

it.each(['first', 'restart', 'reset'])('releases windows on %s without waiting for another listing', async (route) => {
  const fake = createFakeEngine({ screens: { open: true }, navigation: true });
  const { fixtures, session } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  const operation = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' as const };
  /** Do not let the last tab stay alive through a local variable while checking its lifetime. */
  const release = async () => {
    if (route === 'first') {
      const first = (await context.screens())[0]!;
      await context.screen.close();
      return new WeakRef(first);
    }
    const other = await context.newScreen();
    if (route === 'restart') await session.app.open(operation, { restart: true });
    else await session.app.reset(operation);
    return new WeakRef(other);
  };
  const ref = await release();
  await collect();
  expect(ref.deref()).toBeUndefined();
  expect(context.screen).toBe(fixtures.screen);
});

it('does not resurrect a popup closed during the first listing that saw it', async () => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = gate();
  const resume = gate();
  let delay = true;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const listing = await hooks.list(call);
        if (delay) {
          delay = false;
          started.open();
          await resume.promise;
        }
        return listing;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  windows.add('Popup');
  /** Two reads can see the same popup, but the older one can return after it closes. */
  const race = async () => {
    const pending = context.screens();
    await started.promise;
    const popup = (await context.screens())[1]!;
    const opened = await context.newScreen();
    try {
      await popup.close();
    } finally {
      resume.open();
    }
    expect((await pending)[1]).toBe(popup);
    return { ref: new WeakRef(popup), opened };
  };
  const { ref, opened } = await race();
  await collect();
  expect(ref.deref()).toBeUndefined();
  expect((await context.screens())[1]).toBe(opened);
  expect(context.screen).toBe(fixtures.screen);
});

it('keeps a window the caller holds across an unreadable desktop listing', async () => {
  const fake = createFakeEngine({ screens: {} });
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  const windows = fake.screens!;
  windows.add('Document');
  const document = (await context.screens())[1]!;
  windows.relist((open) => open.filter((each) => each.title !== 'Document'));
  expect(await context.screens()).toHaveLength(1);
  windows.relist((open) => open);
  expect((await context.screens())[1]).toBe(document);
});
