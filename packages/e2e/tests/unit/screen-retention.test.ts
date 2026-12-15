import { Session } from 'node:inspector/promises';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { WindowScreen } from '@e2e-dev/core/lib/types';
import type { TestWindowContext } from '../../src/types/context.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';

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

  // WeakRef keeps its target alive until the end of the current job.
  await setImmediate();
  const session = new Session();
  session.connect();
  try {
    await session.post('HeapProfiler.collectGarbage');
  } finally {
    session.disconnect();
  }

  expect(await mainSerial()).toBe(serial);
  windows.add('Other');
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup').toReversed());
  expect((await context.screens())[2]).toBe(held);
  expect(await stale.isClosed()).toBe(true);
  await expect(stale.title()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  expect(discarded.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
});
