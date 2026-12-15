import { Session } from 'node:inspector/promises';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { WindowScreen } from '@e2e-dev/core/lib/types';
import type { TestWindowContext } from '../../src/types/context.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';

it('releases discarded screens without changing the identity of a screen the caller keeps', async () => {
  let builds = 0;
  const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const windows = fake.screens!;
  const { fixtures } = await attemptFixtures(fake.engine);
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
  windows.relist((open) => open.filter((screen) => screen.first));
  await context.screens();
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
  discarded.push(await closeTab());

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
