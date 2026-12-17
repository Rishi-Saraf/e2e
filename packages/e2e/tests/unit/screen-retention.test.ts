import { Session } from 'node:inspector/promises';
import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { defineEngine, EngineError, FIRST_SCREEN } from '@e2e-dev/core/lib/engine/index';
import type { WindowScreen } from '@e2e-dev/core/lib/types';
import type { TestWindowContext } from '../../src/types/context.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine, startWith } from '../helpers/fake-engine.ts';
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

it.each(['switch', 'cleanup', 'list', 'first', 'reset', 'close'])('rejects a superseded locator across a temporary window omission during %s', async (route) => {
  const document = { id: 'document', title: 'Document' };
  const mailbox = { id: 'mailbox', title: 'Mailbox' };
  const other = { id: 'other', title: 'Other' };
  const operation = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' as const };
  const reopen = route === 'reset' || route === 'close';
  const call = { ...operation, screenId: route === 'first' || reopen ? FIRST_SCREEN : document.id };
  const performed: string[] = [];
  let observations = 0;
  let missing = false;
  let replaced = false;
  const list = async () => {
    if (replaced) return { screens: [{ id: 'replacement', title: 'New' }], primaryId: 'replacement' };
    return missing ? { screens: [other] } : { screens: [document, mailbox, other], primaryId: document.id };
  };
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => {
        observations++;
        return { root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } };
      },
      locate: async (_expression, { screenId }) => Array.from({ length: screenId === mailbox.id ? 2_100 : 1 }, (_, i) => ({
        ref: { id: String(i), revision: '' }, role: 'row',
      })),
      actions: { kinds: ['tap'] },
      perform: async (ref) => { performed.push(ref.revision); },
      reset: async () => undefined,
      closeApp: async () => undefined,
      openApp: async () => {
        if (!reopen) throw new EngineError('ENGINE_FAILURE', 'restart failed', { retryable: false });
        replaced = true;
      },
      screens: { list, listForCleanup: list, focus: async () => undefined, close: async () => undefined },
    }),
  });
  const { session } = await attemptFixtures(engine);
  await session.windows.list(operation);
  if (reopen) await session.rootRef(call);
  const rows = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'row', exact: true } } } as const;
  const locate = async () => (await session.locateNodes(rows, call))[0]!.ref;
  const original = await locate();
  const updated = await locate();
  // A large lookup in another window must not evict this window's revisions.
  await session.locateNodes(rows, { ...operation, screenId: mailbox.id });
  missing = true;
  if (reopen) {
    await session.app.switchTab(0, operation);
    if (route === 'reset') await session.app.reset(operation);
    else await session.app.close(operation);
    await session.app.open(operation, {});
  } else if (route === 'switch') {
    await session.app.switchTab(0, operation);
  } else if (route === 'cleanup') {
    await expect(session.app.open(operation, { restart: true })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  } else {
    await session.windows.list(operation);
  }
  await collect();
  missing = false;
  await expect(session.perform(original, { kind: 'tap' }, call)).rejects.toMatchObject({ code: 'NODE_STALE' });
  await session.perform(updated, { kind: 'tap' }, call);
  await session.windows.list(operation);
  await expect(session.perform({ ...original }, { kind: 'tap' }, call)).rejects.toMatchObject({ code: 'NODE_STALE' });
  await session.perform(updated, { kind: 'tap' }, call);
  expect(performed).toEqual([updated.revision, updated.revision]);
  if (reopen) {
    await session.rootRef(call);
    expect(observations).toBe(2);
  }
});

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

it('releases a missing window with an empty id independently of the active screen', async () => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  windows.add('Popup');
  windows.relist((open) => open.map((screen) => screen.title === 'Popup' ? { ...screen, id: '' } : screen));
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  const main = (await context.screens({ title: 'Main' }))[0]!;
  const popup = new WeakRef((await context.screens({ title: 'Popup' }))[0]!);
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
  expect((await context.screens())[0]).toBe(main);
  await collect();
  expect(popup.deref()).toBeUndefined();
});

it.each(['switchTab', 'closeTab'] as const)('releases a missing screen when the agent lists windows for %s in engine order', async (method) => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const { fixtures, session } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  windows.add('Popup');
  const target = windows.add('Target');
  const popup = new WeakRef((await context.screens({ title: 'Popup' }))[0]!);
  // The agent counts the engine's first tab, even when the primary window is listed last.
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup').toReversed());
  await session.app[method](0, { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'agent' });
  expect(fake.operations.map((operation) => operation.method)).toContain(`screens.${method === 'switchTab' ? 'focus' : 'close'}(${target})`);
  await collect();
  expect(popup.deref()).toBeUndefined();
});

it.each(['screen', 'agent', 'replay'])('confirms whether the tab closed when %s reports a close error', async (route) => {
  let builds = 0;
  const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  let discarded = false;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async close(target, call) {
        if (discarded) await hooks.close(target, call);
        throw new EngineError('ENGINE_FAILURE', 'close failed', { retryable: false });
      },
    };
  };
  const { fixtures, session } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  windows.add('Popup');
  windows.add('Sibling');
  const siblingSerial = async () => ((await context.screens())[2] as WindowScreen & { serial: number }).serial;
  const serial = await siblingSerial();
  // Replay addresses a tab by index but attributes the call to the test.
  const origin = route === 'replay' ? 'test' : 'agent';
  const close = async () => {
    const tab = (await context.screens())[1]!;
    const closing = route === 'screen' ? tab.close() : session.app.closeTab(1, { signal: new AbortController().signal, timeoutMs: 1_000, origin });
    // screen.close() already treats a confirmed closure as success.
    if (discarded && route === 'screen') await closing;
    else await expect(closing).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('close failed') });
    return new WeakRef(tab);
  };
  const live = await close();
  await collect();
  expect(live.deref()).toBeDefined();
  discarded = true;
  const closed = await close();
  expect(closed.deref()).toBe(live.deref());
  await collect();
  expect(closed.deref()).toBeUndefined();
  expect((await context.screens())[1]).toMatchObject({ serial });
});

it.each(['primary close', 'restart', 'reset', 'storage'])('releases windows on %s without waiting for another listing', async (route) => {
  const fake = createFakeEngine({ screens: { open: true }, navigation: true, storage: true });
  const { fixtures, session } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  const operation = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' as const };
  /** Do not let the last tab stay alive through a local variable while checking its lifetime. */
  const release = async () => {
    if (route === 'primary close') {
      const first = (await context.screens())[0]!;
      await context.screen.close();
      return new WeakRef(first);
    }
    const other = await context.newScreen();
    if (route === 'restart') {
      fake.screens!.relist(() => []);
      await session.app.open(operation, { restart: true });
    } else if (route === 'storage') await context.storage.set(await context.storage.get());
    else await session.app.reset(operation);
    return new WeakRef(other);
  };
  const ref = await release();
  await collect();
  expect(ref.deref()).toBeUndefined();
  expect(context.screen).toBe(fixtures.screen);
});

it.each(['close', 'restore', 'self-close'])('does not resurrect a popup during a delayed first listing across %s', async (route) => {
  const fake = createFakeEngine({ screens: { open: true }, storage: true });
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
    if (route !== 'close') {
      try {
        if (route === 'restore') await context.storage.set(await context.storage.get());
        else {
          windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
          await context.screens();
        }
      } finally {
        resume.open();
      }
      return { ref: new WeakRef((await pending)[1]!), opened: undefined };
    }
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
  if (opened !== undefined) expect((await context.screens())[1]).toBe(opened);
  expect(context.screen).toBe(fixtures.screen);
});

it('retires a popup discovered by an earlier listing while a newer listing is pending', async () => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = [gate(), gate()] as const;
  const resume = [gate(), gate()] as const;
  let calls = 0;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const index = calls++;
        const listing = await hooks.list(call);
        started[index]?.open();
        await resume[index]?.promise;
        return listing;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  windows.add('Popup');
  /** Neither call knows the popup when it starts. Only the older result includes it. */
  const race = async () => {
    const earlier = context.screens();
    await started[0].promise;
    windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
    const newer = context.screens();
    await started[1].promise;
    const opened = await context.newScreen();
    resume[0].open();
    const popup = (await earlier)[1]!;
    resume[1].open();
    expect(await newer).toHaveLength(1);
    return { retired: new WeakRef(popup), live: new WeakRef(opened) };
  };
  const { retired, live } = await race();
  await collect();
  expect(retired.deref()).toBeUndefined();
  expect(live.deref()).toBeDefined();
  expect((await context.screens())[1]).toBe(live.deref());
});

it('keeps the extension of a popup first seen on a retry after another listing completed', async () => {
  let builds = 0;
  const fake = createFakeEngine({ screens: { open: true }, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = gate();
  const resume = gate();
  let calls = 0;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        if (++calls === 1) {
          started.open();
          await resume.promise;
          throw new EngineError('NODE_STALE', 'window closed during the read', { retryable: true });
        }
        return hooks.list(call);
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  /** Return only the extension value so neither the promise nor its result keeps the screen alive. */
  const popupSerial = async () => ((await context.screens({ title: 'Popup' }))[0] as WindowScreen & { serial: number }).serial;
  const retry = popupSerial();
  await started.promise;
  try {
    await context.screens();
    windows.add('Popup');
  } finally {
    resume.open();
  }
  const serial = await retry;
  expect(calls).toBe(3);
  await collect();
  expect(await popupSerial()).toBe(serial);
});

it.each(['earlier listing', 'later listing', 'cleanup', 'cleanup after closure'])('rechecks a window rediscovered across an omission by %s', async (route) => {
  let builds = 0;
  const fake = createFakeEngine({ screens: {}, navigation: true, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = [gate(), gate()] as const;
  const resume = [gate(), gate()] as const;
  let calls = 0;
  let delay = false;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const index = delay ? calls++ : -1;
        const listing = await hooks.list(call);
        started[index]?.open();
        await resume[index]?.promise;
        return listing;
      },
    };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  windows.add('Document');
  const closed = route === 'cleanup after closure';
  const missing = route === 'later listing' ? 1 : 0;
  const present = missing === 0 ? 1 : 0;
  /** Hold the screen across the omission, then keep only the extension value and a weak reference. */
  const rediscover = async () => {
    const held = (await context.screens())[1] as WindowScreen & { serial: number };
    delay = true;
    const read = (index: number) => {
      windows.relist((open) => (index === missing ? open.slice(0, 1) : open));
      if (index === missing && route.startsWith('cleanup')) {
        return session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
      }
      return context.screens().then((screens) => screens[1]);
    };
    const first = read(0);
    await started[0].promise;
    const second = read(1);
    await started[1].promise;
    delay = false;
    windows.relist((open) => (closed ? open.slice(0, 1) : open));
    resume[missing].open();
    await (missing === 0 ? first : second);
    // The overlapping cleanup runs in the background after app.open returns.
    await setImmediate();
    resume[present].open();
    expect(await (present === 0 ? first : second)).toBe(held);
    return { ref: new WeakRef(held), serial: held.serial };
  };
  const { ref, serial } = await rediscover();
  await collect();
  if (closed) {
    expect(ref.deref()).toBeUndefined();
  } else {
    expect(ref.deref()?.serial).toBe(serial);
    expect((await context.screens())[1]).toBe(ref.deref());
  }
});

it.each(['status', 'title', 'filter', 'wait', 'close'])('tracks a rediscovered window when a listing returns no wrapper to the caller during %s', async (route) => {
  let builds = 0;
  const fake = createFakeEngine({ screens: {}, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  const windows = fake.screens!;
  windows.add('Document');
  /** Drop the caller's reference only after a listing has confirmed that the window is open again. */
  const rediscover = async () => {
    const held = (await context.screens())[1] as WindowScreen & { serial: number };
    const serial = held.serial;
    windows.relist((open) => open.slice(0, 1));
    expect(await context.screens()).toHaveLength(1);
    await collect();
    expect(held.serial).toBe(serial);
    windows.relist((open) => open);
    if (route === 'title') expect(await held.title()).toBe('Document');
    else if (route === 'filter') expect(await context.screens({ title: 'Main' })).toHaveLength(1);
    else if (route === 'wait') expect(await (await context.waitForScreen({ title: 'Main' })).title()).toBe('Main');
    else expect(await held.isClosed()).toBe(false);
    if (route === 'close') await held.close();
    return { ref: new WeakRef(held), serial };
  };
  const { ref, serial } = await rediscover();
  await collect();
  if (route === 'close') {
    expect(ref.deref()).toBeUndefined();
    expect(await context.screens()).toHaveLength(1);
  } else {
    expect(ref.deref()?.serial).toBe(serial);
    expect((await context.screens())[1]).toBe(ref.deref());
  }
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

it.each(['app.open', 'screen.navigate', 'overlapping reopen failures', 'navigation failing first', 'two overlapping navigations'])('releases a pre-reset popup delivered during %s', async (method) => {
  const captured = gate();
  const deliver = gate();
  const opening = gate();
  const finish = gate();
  const navigating = gate();
  const failNavigation = gate();
  const twice = method === 'two overlapping navigations';
  const overlap = twice || method === 'overlapping reopen failures' || method === 'navigation failing first';
  let id = 'old';
  const reopen = async () => {
    if (!twice) id = 'new';
    opening.open();
    await finish.promise;
    if (overlap) throw new EngineError('UNSUPPORTED_CAPABILITY', 'cannot reopen', { retryable: false });
  };
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      reset: async () => { id = ''; },
      openApp: reopen,
      navigate: async ({ url }) => {
        if (!overlap || url === 'https://example.test/first') return reopen();
        id = 'new';
        navigating.open();
        await failNavigation.promise;
        throw new EngineError('ENGINE_FAILURE', 'navigation failed', { retryable: false });
      },
      screens: {
        async list() {
          const screens = id === '' ? [] : [{ id, title: id }];
          captured.open();
          await deliver.promise;
          return { screens };
        },
        listForCleanup(call) { return this.list(call); },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const listing = context.screens({ title: 'old' }).then(([popup]) => new WeakRef(popup!));
  await captured.promise;
  await context.storage.clear();
  const navigate = () => context.screen.navigate('https://example.test');
  const pending = twice || method === 'screen.navigate' ? context.screen.navigate('https://example.test/first') : context.app.open();
  await opening.promise;
  deliver.open();
  const popup = await listing;
  if (overlap) {
    // The second operation sees no pending listing. It still needs to confirm the old discovery.
    const second = navigate();
    await navigating.promise;
    const rejectNavigation = async () => {
      failNavigation.open();
      await expect(second).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    };
    if (method === 'navigation failing first') await rejectNavigation();
    finish.open();
    await expect(pending).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    if (method !== 'navigation failing first') await rejectNavigation();
  } else {
    finish.open();
    await pending;
  }
  await collect();
  expect(popup.deref()).toBeUndefined();
  expect(await context.screens({ title: 'new' })).toHaveLength(1);
});

it.each(['before', 'after'])('keeps a replacement delivered by a pre-reset listing when navigation is refused %s the reopen completes', async (order) => {
  const started = gate();
  const read = gate();
  const opening = gate();
  const finish = gate();
  let id = 'old';
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      reset: async () => { id = ''; },
      openApp: async () => {
        id = 'replacement';
        opening.open();
        await finish.promise;
      },
      navigate: async () => { throw new EngineError('UNSUPPORTED_CAPABILITY', 'cannot navigate', { retryable: false }); },
      screens: {
        async list() {
          started.open();
          await read.promise;
          return { screens: [{ id, title: id }] };
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const listing = context.screens({ title: 'replacement' }).then(([screen]) => new WeakRef(screen!));
  await started.promise;
  await context.storage.clear();
  const pending = context.app.open();
  await opening.promise;
  read.open();
  const replacement = await listing;
  const refuse = () => expect(context.screen.navigate('https://example.test')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  if (order === 'before') await refuse();
  finish.open();
  await pending;
  if (order === 'after') await refuse();
  await collect();
  expect(replacement.deref()).toBeDefined();
  expect((await context.screens())[0]).toBe(replacement.deref());
});

it('does not check for an old popup again after a swipe failed on the closed window', async () => {
  let cleanupReads = 0;
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      actions: { kinds: ['swipe'] },
      perform: async () => undefined,
      observe: async () => { throw new EngineError('ENGINE_FAILURE', 'closed', { retryable: false }); },
      reset: async () => undefined,
      openApp: async () => undefined,
      screens: {
        list: async () => ({ screens: [{ id: 'popup', title: 'Popup' }] }),
        listForCleanup: async () => {
          cleanupReads++;
          return { screens: [] };
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const [popup] = await context.screens();
  await context.storage.clear();
  await expect(popup!.swipe({ direction: 'up' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'closed' });
  await context.app.open();
  await setImmediate();
  expect(cleanupReads).toBe(0);
});

it.each(['unsupported', 'restart', 'navigation', 'navigation still pending', 'navigation after a failed swipe', 'navigation interrupted by reset'])('keeps a reset authoritative over a delayed listing after a refused reopen (%s)', async (route) => {
  const captured = gate();
  const deliver = gate();
  const navigating = gate();
  const refuse = gate();
  const swipe = route === 'navigation after a failed swipe';
  const interrupted = route === 'navigation interrupted by reset';
  let closed = false;
  let reads = 0;
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      actions: { kinds: ['swipe'] },
      perform: async () => undefined,
      observe: async () => {
        if (closed) throw new EngineError('ENGINE_FAILURE', 'closed', { retryable: false });
        return { root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } };
      },
      reset: async () => { closed = true; },
      navigate: async () => {
        navigating.open();
        await refuse.promise;
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'this link cannot reopen the app', { retryable: false });
      },
      screens: {
        async list() {
          reads++;
          const screens = closed ? [] : [{ id: 'popup', title: 'Popup' }];
          if (swipe && reads === 1) return { screens };
          captured.open();
          await deliver.promise;
          return { screens };
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  let held = swipe ? (await context.screens())[0] : undefined;
  const listing = context.screens().then(([popup]) => new WeakRef(popup!));
  await captured.promise;
  if (!interrupted) await context.storage.clear();
  if (held) {
    await expect(held.swipe({ direction: 'up' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'closed' });
    held = undefined;
  }
  const navigation = route.startsWith('navigation');
  const reopen = navigation ? context.screen.navigate('https://example.test') : context.app.open({ restart: route === 'restart' });
  const refused = expect(reopen).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  if (navigation) await navigating.promise;
  if (interrupted) await context.storage.clear();
  if (route !== 'navigation still pending' && !swipe) {
    refuse.open();
    await refused;
  }
  deliver.open();
  const popup = await listing;
  refuse.open();
  await refused;
  await collect();
  expect(reads).toBe(swipe ? 2 : 1);
  expect(popup.deref()).toBeUndefined();
});

it.each([
  ['restart', true],
  ['restart', false],
  ['open', true],
  ['open', false],
] as const)('keeps a replacement seen before %s reports an unsupported window read (cleanup hook: %s)', async (method, cleanup) => {
  const started = gate();
  const deliver = gate();
  const launched = gate();
  const finish = gate();
  const window = (id: string) => ({ id, title: id });
  let id = 'old';
  let reads = 0;
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      reset: async () => { id = ''; },
      openApp: async () => {
        id = 'new';
        launched.open();
        await finish.promise;
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'replacement read refused', { retryable: false });
      },
      screens: {
        async list() {
          if (++reads > 1) return { screens: [window(id)] };
          const old = window(id);
          started.open();
          await deliver.promise;
          return { screens: [old, window(id)] };
        },
        ...(cleanup ? { listForCleanup: async () => ({ screens: [window(id)] }) } : {}),
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const listing = context.screens().then(([old, fresh]) => ({ old: new WeakRef(old!), fresh: new WeakRef(fresh!) }));
  await started.promise;
  await context.storage.clear();
  const restart = context.app.open({ restart: method === 'restart' });
  await launched.promise;
  deliver.open();
  const { old, fresh } = await listing;
  finish.open();
  await expect(restart).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('replacement read refused') });
  await collect();
  expect(reads).toBe(1);
  expect(fresh.deref()).toBeDefined();
  if (cleanup) expect(old.deref()).toBeUndefined();
  expect((await context.screens())[0]).toBe(fresh.deref());
  await collect();
  expect(old.deref()).toBeUndefined();
});

it.each(['ok', 'ENGINE_FAILURE', 'UNSUPPORTED_CAPABILITY'] as const)('checks the old windows after an ordinary open relaunches a stopped app (%s)', async (outcome) => {
  let stopped = false;
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    onNavigate() {
      stopped = true;
      if (outcome !== 'ok') throw new EngineError(outcome, 'cannot read the replacement', { retryable: false });
    },
  });
  fake.screens!.relist((open) => stopped ? [] : open);
  const { fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const prior = new WeakRef((await context.screens())[0]!);
  const opening = context.app.open();
  if (outcome === 'ok') await opening;
  else await expect(opening).rejects.toMatchObject({ code: outcome });
  await collect();
  expect(prior.deref()).toBeUndefined();
});

it('leaves screens alone when the engine does not support resetting storage', async () => {
  const fake = createFakeEngine({ screens: {} });
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  const count = () => fake.operations.filter((call) => call.method === 'screens.list').length;
  const [first] = await context.screens();
  const initial = count();
  await expect(context.storage.clear()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  expect(count()).toBe(initial);
  expect((await context.screens())[0]).toBe(first);
});

it('keeps the open screen and its extension when storage restoration fails', async () => {
  let builds = 0;
  const fake = createFakeEngine({
    screens: {},
    storage: true,
    onRestore() { throw new Error('restore failed'); },
    extend: () => () => ({ screen: () => ({ serial: ++builds }) }),
  });
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  const serial = async () => ((await context.screens())[0] as WindowScreen & { serial: number }).serial;
  const first = await serial();
  const saved = await context.storage.get();
  await expect(context.storage.set(saved)).rejects.toThrow('restore failed');
  await collect();
  expect(await serial()).toBe(first);
});

it.each(['tab', 'restore'])('releases a screen closed by %s while newScreen is still resolving', async (route) => {
  const fake = createFakeEngine({ screens: { open: true }, storage: true });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = gate();
  const resume = gate();
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async open(call) {
        const opened = await hooks.open!(call);
        started.open();
        await resume.promise;
        return opened;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  /** Drop the promise as well as its result before collecting. */
  const race = async () => {
    const pending = context.newScreen();
    await started.promise;
    try {
      if (route === 'restore') await context.storage.set(await context.storage.get());
      else await (await context.screens())[1]!.close();
    } finally {
      resume.open();
    }
    return new WeakRef(await pending);
  };
  const ref = await race();
  await collect();
  expect(ref.deref()).toBeUndefined();
  expect(context.screen).toBe(fixtures.screen);
});

it.each(['restart', 'reset'])('reuses the pinned viewport root after %s', async (route) => {
  let observations = 0;
  const fake = createFakeEngine({ screens: {}, navigation: true, observe: () => { observations++; } });
  const { session } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const call = { screenId: FIRST_SCREEN, signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' as const };
  const root = await session.rootRef(call);
  if (route === 'restart') await session.app.open(call, { restart: true });
  else {
    await session.app.reset(call);
    await session.app.open(call, {});
  }
  expect(await session.rootRef(call)).toEqual(root);
  expect(observations).toBe(1);
});

it.each(['listing', 'open'])('retires a pre-restart %s that returns during replacement navigation', async (route) => {
  const captured = gate();
  const release = gate();
  const navigating = gate();
  const resume = gate();
  const fake = createFakeEngine({
    screens: { open: true },
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
    },
  });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    /** Capture the previous app's windows, but deliver them after replacement begins. */
    const delay = async <T>(work: Promise<T>): Promise<T> => {
      const value = await work;
      captured.open();
      await release.promise;
      return value;
    };
    return { ...hooks, list: (call) => delay(hooks.list(call)), open: (call) => delay(hooks.open!(call)) };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' as const };
  /** Drop the caller's reference before checking for collection. */
  const race = async () => {
    if (route === 'listing') windows.add('Popup');
    const pending = route === 'listing' ? context.screens().then((screens) => screens[1]!) : context.newScreen();
    await captured.promise;
    const restart = session.app.open(operation, { restart: true });
    await navigating.promise;
    windows.relist((open) => open.slice(0, 1));
    release.open();
    const old = await pending;
    resume.open();
    await restart;
    return new WeakRef(old);
  };
  const old = await race();
  await collect();
  expect(old.deref()).toBeUndefined();
});

it('releases windows first listed while a restart is queued behind navigation', async () => {
  const queued = gate();
  const proceed = gate();
  let replaced = false;
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      queued.open();
      await proceed.promise;
      replaced = true;
    },
  });
  const windows = fake.screens!;
  windows.add('Previous');
  windows.relist((open) => replaced ? open.filter((screen) => screen.title !== 'Previous') : open);
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' as const };
  const restart = session.app.open(operation, { restart: true });
  await queued.promise;
  const [previous] = (await context.screens({ title: 'Previous' })).map((screen) => new WeakRef(screen));
  proceed.open();
  await restart;
  await collect();
  expect(previous!.deref()).toBeUndefined();
});

it.each(['close', 'reset', 'restore'])('checks the whole session after %s queues behind a navigation', async (route) => {
  const started = gate();
  const closing = gate();
  const proceed = gate();
  let closed = false;
  /** The web engine queues these operations behind navigation on the pinned screen. */
  const close = async () => {
    closing.open();
    await proceed.promise;
    closed = true;
  };
  const engine = defineEngine({
    name: 'queued',
    platform: 'queued',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      navigate: async () => {
        started.open();
        await proceed.promise;
      },
      closeApp: close,
      reset: close,
      storage: { get: async () => ({ data: new Blob(['state']) }), set: close },
      screens: {
        listForCleanup(call) { return this.list(call); },
        async list(call) {
          // Web rejects a listing addressed to a screen after the last tab closes.
          if (closed && call.screenId !== undefined) throw new Error('no page open');
          return { screens: closed ? [] : [{ id: 'main', title: 'Main' }, { id: 'popup', title: 'Popup' }] };
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
    }),
  });
  const { fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const moving = context.screen.navigate('https://example.test/next');
  await started.promise;
  const done = route === 'close' ? context.app.close()
    : route === 'reset' ? context.storage.clear()
    : context.storage.set(await context.storage.get());
  await closing.promise;
  const popup = await context.screens({ title: 'Popup' }).then(([screen]) => new WeakRef(screen!));
  proceed.open();
  await Promise.all([moving, done]);
  await collect();
  expect(popup.deref()).toBeUndefined();
});

it('waits for a requested listing when an older engine has no cleanup method', async () => {
  const fake = createFakeEngine({ screens: {}, navigation: true });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    delete hooks.listForCleanup;
    return hooks;
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const listings = () => fake.operations.filter((call) => call.method === 'screens.list').length;
  windows.add('Popup');
  const discarded = await context.screens({ title: 'Popup' }).then(([screen]) => new WeakRef(screen!));
  windows.relist((open) => open.slice(0, 1));
  const before = listings();
  await session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
  expect(listings()).toBe(before);
  await collect();
  expect(discarded.deref()).toBeDefined();
  await expect(context.screens()).resolves.toHaveLength(1);
  await collect();
  expect(discarded.deref()).toBeUndefined();
  expect(listings()).toBe(before + 1);
});

it('confirms known windows on restart and preserves extensions when the engine reattaches', async () => {
  let builds = 0;
  const fake = createFakeEngine({ screens: {}, navigation: true, extend: () => () => ({ screen: () => ({ serial: ++builds }) }) });
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const count = () => fake.operations.filter((call) => call.method === 'screens.list').length;
  const restart = () => session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
  const initial = count();
  await restart();
  expect(count()).toBe(initial);

  // A desktop engine can reattach to the same app with its existing windows.
  const serial = async () => ((await context.screens())[0] as WindowScreen & { serial: number }).serial;
  const first = await serial();
  const before = count();
  await restart();
  await collect();
  expect(await serial()).toBe(first);
  expect(count()).toBe(before + 2);
});

it('finishes a restart while the follow-up listing is stalled and cancels it on disposal', async () => {
  const navigating = gate();
  const resume = gate();
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
    },
  });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const unblock = gate();
  let pending: AbortSignal | undefined;
  const reads: string[] = [];
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      list(call) {
        reads.push('list');
        return hooks.list(call);
      },
      async listForCleanup(call) {
        reads.push('cleanup');
        pending = call.signal;
        await unblock.promise;
        return hooks.list(call);
      },
    };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' as const };
  const restart = session.app.open(operation, { restart: true });
  await navigating.promise;
  await (fixtures.context as TestWindowContext).screens();
  resume.open();
  try {
    expect(await Promise.race([restart.then(() => 'done'), setImmediate('waiting')])).toBe('done');
    expect(pending?.aborted).toBe(false);
    expect(reads).toEqual(['list', 'cleanup']);
    await session.close(operation);
    expect(pending?.aborted).toBe(true);
  } finally {
    unblock.open();
    await restart;
  }
});

it.each(['closed', 'open'])('tracks whether the window is %s when newScreen settles after the restart', async (state) => {
  const queued = gate();
  const proceed = gate();
  const opened = gate();
  const deliver = gate();
  const fake = createFakeEngine({
    screens: { open: true },
    navigation: true,
    async onNavigate() {
      queued.open();
      await proceed.promise;
    },
  });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async open(call) {
        const result = await hooks.open!(call);
        if (state === 'closed') await hooks.close({ id: result.id }, call);
        opened.open();
        await deliver.promise;
        return result;
      },
    };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  /** Release the promise holding the result before collecting. */
  const race = async () => {
    const restart = session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
    await queued.promise;
    const pending = context.newScreen();
    await opened.promise;
    proceed.open();
    await restart;
    await setImmediate();
    deliver.open();
    return new WeakRef(await pending);
  };
  const ref = await race();
  await collect();
  if (state === 'closed') expect(ref.deref()).toBeUndefined();
  else expect(ref.deref()).toBe((await context.screens())[1]);
});

it.each(['before', 'after'])('releases a provisional newScreen listed %s its creation rejects', async (delivery) => {
  const created = gate();
  const reject = gate();
  const captured = gate();
  const deliver = gate();
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async open(call) {
        const { id } = await hooks.open!(call);
        created.open();
        await reject.promise;
        await hooks.close!({ id }, call);
        throw new EngineError('ENGINE_FAILURE', 'tab preparation failed', { retryable: false });
      },
      async list(call) {
        const result = await hooks.list(call);
        if (result.screens.length === 2) {
          captured.open();
          await deliver.promise;
        }
        return result;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  const opening = context.newScreen();
  await created.promise;
  const listing = context.screens().then(([main, tab]) => [new WeakRef(main!), new WeakRef(tab!)] as const);
  await captured.promise;
  if (delivery === 'before') {
    deliver.open();
    await listing;
  }
  reject.open();
  await expect(opening).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('tab preparation failed') });
  deliver.open();
  const [main, tab] = await listing;
  await collect();
  expect(tab.deref()).toBeUndefined();
  expect(main.deref()).toBeDefined();
  expect(main.deref()).toBe((await context.screens())[0]);
});

it.each(['app.open', 'screen.navigate'])('releases only the provisional screen discarded when %s fails', async (route) => {
  const navigating = gate();
  const resume = gate();
  let discarded = false;
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
      discarded = true;
      throw new EngineError('ENGINE_FAILURE', 'navigation failed', { retryable: false });
    },
  });
  const windows = fake.screens!;
  windows.relist((open) => discarded ? open.filter((screen) => screen.title !== 'Main') : open);
  const { fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  await context.screen.close();
  const opening = route === 'app.open' ? context.app.open() : context.screen.navigate('/next');
  await navigating.promise;
  windows.add('Survivor');
  const first = async (title: string) => new WeakRef((await context.screens({ title }))[0]!);
  const provisional = await first('Main');
  const survivor = await first('Survivor');
  resume.open();
  await expect(opening).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('navigation failed') });
  await collect();
  expect(provisional.deref()).toBeUndefined();
  expect(survivor.deref()).toBeDefined();
  expect(survivor.deref()).toBe((await context.screens({ title: 'Survivor' }))[0]);
});

it.each([
  ['before', 'ENGINE_FAILURE'],
  ['after', 'ENGINE_FAILURE'],
  ['before', 'UNSUPPORTED_CAPABILITY'],
  ['after', 'UNSUPPORTED_CAPABILITY'],
] as const)('keeps the restart error when navigation fails %s the old tabs close (%s)', async (when, code) => {
  let builds = 0;
  let closed = false;
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    onNavigate() {
      closed = when === 'after';
      throw new EngineError(code, 'cannot read the window', { retryable: false });
    },
    extend: () => () => ({ screen: () => ({ serial: ++builds }) }),
  });
  fake.screens!.relist((open) => closed ? [] : open);
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const current = async () => {
    const screen = (await context.screens())[0] as WindowScreen & { serial: number };
    return { ref: new WeakRef(screen), serial: screen.serial };
  };
  const { ref, serial } = await current();
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' } as const;
  await expect(session.app.open(operation, { restart: true })).rejects.toMatchObject({
    code, message: expect.stringContaining('cannot read the window'),
  });
  await collect();
  if (when === 'after') expect(ref.deref()).toBeUndefined();
  else expect((await current()).serial).toBe(serial);
});

it.each(['open', 'restart'])('rechecks a delayed listing that arrives after cleanup for a successful %s', async (route) => {
  const captured = gate();
  const deliver = gate();
  const fake = createFakeEngine({ screens: {}, navigation: true });
  const windows = fake.screens!;
  windows.add('Popup');
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const result = await hooks.list(call);
        if (result.screens.length === 2) {
          captured.open();
          await deliver.promise;
        }
        return result;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const pending = context.screens().then(([main, popup]) => [new WeakRef(main!), new WeakRef(popup!)] as const);
  await captured.promise;
  windows.relist((open) => open.filter((screen) => screen.title !== 'Popup'));
  await context.app.open({ restart: route === 'restart' });
  await setImmediate();
  deliver.open();
  const [main, popup] = await pending;
  await collect();
  expect(popup.deref()).toBeUndefined();
  expect(main.deref()).toBeDefined();
  expect(main.deref()).toBe((await context.screens())[0]);
});

it.each(['ENGINE_FAILURE', 'UNSUPPORTED_CAPABILITY'] as const)('releases a delayed snapshot from before a restart that fails after closure (%s)', async (code) => {
  const started = gate();
  const resume = gate();
  let closed = false;
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    onNavigate() {
      closed = true;
      throw new EngineError(code, 'replacement offline', { retryable: false });
    },
  });
  const windows = fake.screens!;
  windows.relist((open) => closed ? [] : open);
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const listing = await hooks.list(call);
        if (!closed) {
          started.open();
          await resume.promise;
        }
        return listing;
      },
    };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const pending = context.screens().then(([screen]) => new WeakRef(screen!));
  await started.promise;
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' } as const;
  await expect(session.app.open(operation, { restart: true })).rejects.toMatchObject({ code });
  await setImmediate();
  resume.open();
  const ref = await pending;
  await collect();
  expect(ref.deref()).toBeUndefined();
});

it('keeps the restart result and the replacement screen when the follow-up listing fails', async () => {
  const navigating = gate();
  const resume = gate();
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
    },
  });
  const windows = fake.screens!;
  let listings = 0;
  windows.relist((open) => {
    if (++listings === 2) throw new EngineError('ENGINE_FAILURE', 'window server unavailable', { retryable: false });
    return open;
  });
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const restart = session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
  await navigating.promise;
  windows.add('Replacement');
  const [ref] = (await context.screens({ title: 'Replacement' })).map((screen) => new WeakRef(screen));
  resume.open();
  await restart;
  await collect();
  expect(listings).toBe(2);
  expect(ref!.deref()).toBe((await context.screens({ title: 'Replacement' }))[0]);
});

it('keeps a replacement screen listed while a restart finishes navigating', async () => {
  const navigating = gate();
  const resume = gate();
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
    },
  });
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' as const };
  const restart = session.app.open(operation, { restart: true });
  await navigating.promise;
  fake.screens!.add('Replacement');
  const [ref] = (await context.screens({ title: 'Replacement' })).map((screen) => new WeakRef(screen));
  resume.open();
  await restart;
  await collect();
  expect(ref!.deref()).toBe((await context.screens({ title: 'Replacement' }))[0]);
});

it.each(['before', 'after'])('releases a pinned screen listed %s its close during restart', async (order) => {
  const navigating = gate();
  const resume = gate();
  const listed = gate();
  const deliver = gate();
  const checked = gate();
  const confirm = gate();
  const fake = createFakeEngine({
    screens: {},
    navigation: true,
    async onNavigate() {
      navigating.open();
      await resume.promise;
    },
  });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  let reads = 0;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const snapshot = await hooks.list(call);
        // The user listing and close's status check see the new primary, but both reply after restart.
        if (++reads === 1) {
          listed.open();
          await deliver.promise;
        } else if (reads === 2) {
          checked.open();
          await confirm.promise;
        }
        return snapshot;
      },
    };
  };
  const { fixtures, session } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext;
  const restart = session.app.open({ signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' }, { restart: true });
  await navigating.promise;
  const listing = context.screens().then(([screen]) => new WeakRef(screen!));
  await listed.promise;
  const closing = context.screen.close();
  await checked.promise;
  resume.open();
  await restart;
  if (order === 'before') {
    deliver.open();
    await listing;
    await setImmediate();
  }
  confirm.open();
  await closing;
  deliver.open();
  const ref = await listing;
  await collect();
  expect(ref.deref()).toBeUndefined();

  windows.add('Next');
  const next = await context.screens().then(([screen]) => new WeakRef(screen!));
  await collect();
  expect(next.deref()).toBe((await context.screens())[0]);
});

it('preserves window roles supplied by getters when checking and closing the pinned screen', async () => {
  const fake = createFakeEngine({ screens: {} });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        const result = await hooks.list(call);
        return new (class {
          readonly screens = result.screens;
          get primaryId() { return result.primaryId; }
          get activeId() { return result.activeId; }
        })();
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext;
  expect(await context.screen.isClosed()).toBe(false);
  expect(await context.screen.isActive()).toBe(true);
  await context.screen.close();
  expect(windows.list()).toHaveLength(0);
});

it.each([
  ['listing', 'reset'],
  ['open', 'restore'],
  ['listing', 'navigation after reset'],
  ['open', 'navigation after restore'],
  ['listing', 'restart'],
  ['open', 'restart'],
  ['listing', 'navigation'],
  ['open', 'navigation'],
  ['listing', 'later listing'],
])('keeps the extension when a delayed %s first observes a new window after %s', async (route, overlap) => {
  let builds = 0;
  const pending = gate();
  const read = gate();
  const navigating = gate();
  const finish = gate();
  const fake = createFakeEngine({
    screens: { open: true },
    navigation: true,
    storage: true,
    extend: () => () => ({ screen: () => ({ serial: ++builds }) }),
    async onNavigate() {
      navigating.open();
      if (overlap === 'navigation') await finish.promise;
    },
  });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  let delayed = true;
  /** Delay discovery itself, so the result can include a window created after the call started. */
  const beforeRead = async () => {
    if (!delayed) return;
    delayed = false;
    pending.open();
    await read.promise;
  };
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        await beforeRead();
        return hooks.list(call);
      },
      async open(call) {
        await beforeRead();
        return hooks.open!(call);
      },
    };
  };
  const { session, fixtures } = await attemptFixtures(fake.engine, { app: { url: 'https://example.test' } });
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' as const };
  /** Only keep the extension's serial across collection. */
  const discover = async () => {
    const result = route === 'listing' ? context.screens().then((list) => list.at(-1)!) : context.newScreen();
    await pending.promise;
    if (overlap === 'reset' || overlap === 'navigation after reset') await session.app.reset(operation);
    if (overlap === 'restore' || overlap === 'navigation after restore') await context.storage.set(await context.storage.get());
    const reopen = overlap === 'reset' || overlap === 'restore';
    const restart = overlap === 'later listing' ? context.screens()
      : overlap.startsWith('navigation after') ? context.screen.navigate('/next')
      : session.app.open(operation, { restart: !reopen });
    if (overlap === 'navigation') await navigating.promise;
    else await restart;
    if (route === 'listing') windows.add('New');
    read.open();
    const screen = await result;
    finish.open();
    await restart;
    return (screen as WindowScreen & { serial: number }).serial;
  };
  const serial = await discover();
  await collect();
  expect(((await context.screens()).at(-1) as WindowScreen & { serial: number }).serial).toBe(serial);
});

it('releases windows on app close without a subsequent listing', async () => {
  let open = true;
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      screens: {
        list: async () => ({ screens: open ? [{ id: 'main', title: 'Main' }] : [] }),
        focus: async () => undefined,
        close: async () => undefined,
      },
      closeApp: async () => { open = false; },
    }),
  });
  const { session, fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const [first] = (await context.screens()).map((screen) => new WeakRef(screen));
  await session.app.close({ signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' });
  await collect();
  expect(open).toBe(false);
  expect(first!.deref()).toBeUndefined();
});

it.each(['listing', 'open'])('confirms a popup omitted by an overlapping snapshot after %s', async (route) => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const first = gate();
  const discover = gate();
  const captured = gate();
  const deliver = gate();
  let reads = 0;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        if (++reads === 1 && route === 'listing') {
          first.open();
          await discover.promise;
          return hooks.list(call);
        }
        const result = await hooks.list(call);
        captured.open();
        await deliver.promise;
        return result;
      },
      async open(call) {
        const screen = await hooks.open!(call);
        first.open();
        await discover.promise;
        return screen;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  /** The snapshot omits a window either because it was not open yet or because it already closed. */
  const race = async () => {
    const pending = route === 'listing' ? context.screens().then((list) => list[1]!) : context.newScreen();
    await first.promise;
    if (route === 'open') windows.relist((open) => open.slice(0, 1));
    const snapshot = context.screens();
    await captured.promise;
    if (route === 'listing') windows.add('New');
    discover.open();
    const ref = new WeakRef(await pending);
    deliver.open();
    expect(await snapshot).toHaveLength(1);
    return ref;
  };
  const popup = await race();
  await collect();
  if (route === 'open') expect(popup.deref()).toBeUndefined();
  else {
    expect(popup.deref()).toBeDefined();
    expect((await context.screens())[1]).toBe(popup.deref());
  }
});

it.each([
  ['listing', 'before'],
  ['listing', 'after'],
  ['open', 'before'],
  ['open', 'after'],
])('releases a popup from %s when an earlier read returns %s it', async (route, order) => {
  const fake = createFakeEngine({ screens: { open: true } });
  const windows = fake.screens!;
  const hooksFor = windows.hooksFor;
  const started = gate();
  const read = gate();
  const captured = gate();
  const returnPopup = gate();
  let reads = 0;
  windows.hooksFor = (handle) => {
    const hooks = hooksFor(handle);
    return {
      ...hooks,
      async list(call) {
        if (++reads === 1) {
          started.open();
          await read.promise;
          return hooks.list(call);
        }
        const result = await hooks.list(call);
        captured.open();
        await returnPopup.promise;
        return result;
      },
      async open(call) {
        const result = await hooks.open!(call);
        captured.open();
        await returnPopup.promise;
        return result;
      },
    };
  };
  const { fixtures } = await attemptFixtures(fake.engine);
  const context = fixtures.context as TestWindowContext & { newScreen(): Promise<WindowScreen> };
  /** The first call observes the closed popup after the second has already seen it open. */
  const race = async () => {
    const earlier = context.screens();
    await started.promise;
    if (route === 'listing') windows.add('New');
    const popup = route === 'listing' ? context.screens().then((list) => list[1]!) : context.newScreen();
    await captured.promise;
    windows.relist((open) => open.slice(0, 1));
    if (order === 'before') {
      read.open();
      await earlier;
    }
    returnPopup.open();
    const ref = new WeakRef(await popup);
    read.open();
    expect(await earlier).toHaveLength(1);
    return ref;
  };
  const popup = await race();
  await collect();
  expect(popup.deref()).toBeUndefined();
});

it.each([
  ['app.open', 'sequential'],
  ['screen.navigate', 'sequential'],
  ['app.open', 'after close, before open reply'],
  ['screen.navigate', 'after close, before open reply'],
  ['app.open', 'queued'],
  ['screen.navigate', 'queued'],
  ['app.open', 'during navigation'],
  ['screen.navigate', 'during navigation'],
  ['app.open', 'before close reply'],
  ['screen.navigate', 'after close reply'],
  ['app.open', 'before either reply'],
  ['app.open', 'opening first'],
] as const)('preserves a replacement discovered across app close and %s (%s)', async (method, timing) => {
  const started = gate();
  const resume = gate();
  const closing = gate();
  const releaseClose = gate();
  const closed = gate();
  const acknowledge = gate();
  const delayed = timing === 'before close reply' || timing === 'after close reply' || timing === 'before either reply';
  const reopening = timing === 'after close, before open reply';
  const opening = gate();
  const create = gate();
  const visible = gate();
  const finish = gate();
  let builds = 0;
  let current = 'old';
  /** A queued open can expose the new tab before navigation finishes. */
  const reopen = async () => {
    opening.open();
    await create.promise;
    current = 'new';
    visible.open();
    await finish.promise;
  };
  const engine = defineEngine({
    name: 'reader',
    platform: 'reader',
    version: '1.0.0',
    start: startWith({
      observe: async () => ({ root: { ref: { id: 'root', revision: '1' }, role: 'window' }, viewport: { width: 1, height: 1 } }),
      extend: () => ({ screen: () => ({ serial: ++builds }) }),
      screens: {
        listForCleanup(call) { return this.list(call); },
        async list() {
          started.open();
          await resume.promise;
          return { screens: [{ id: current, title: current }] };
        },
        focus: async () => undefined,
        close: async () => undefined,
      },
      closeApp: async () => {
        closing.open();
        await releaseClose.promise;
        current = '';
        closed.open();
        await acknowledge.promise;
      },
      openApp: reopen,
      navigate: reopen,
    }),
  });
  const { session, fixtures } = await attemptFixtures(engine);
  const context = fixtures.context as TestWindowContext;
  const operation = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' as const };
  /** Release the pending promise and everything it returns before collecting. */
  const discover = async () => {
    const pending = context.screens();
    await started.promise;
    const reopenApp = () => method === 'app.open' ? session.app.open(operation, {}) : context.screen.navigate('https://example.test/next');
    const early = timing === 'opening first' ? reopenApp() : undefined;
    if (early) await opening.promise;
    const close = session.app.close(operation);
    await closing.promise;
    if (!delayed) acknowledge.open();
    if (timing === 'sequential' || reopening) {
      releaseClose.open();
      await close;
    }
    const open = early ?? reopenApp();
    await opening.promise;
    releaseClose.open();
    await closed.promise;
    if (!delayed) await close;
    create.open();
    await visible.promise;
    if (!reopening && timing !== 'during navigation' && timing !== 'before either reply') {
      finish.open();
      await open;
    }
    if (timing === 'after close reply') {
      acknowledge.open();
      await close;
    }
    resume.open();
    const screen = (await pending)[0] as WindowScreen & { serial: number };
    acknowledge.open();
    await close;
    finish.open();
    await open;
    return { ref: new WeakRef(screen), serial: screen.serial };
  };
  const { ref, serial } = await discover();
  await collect();
  expect(current).toBe('new');
  expect(ref.deref()).toBeDefined();
  const next = (await context.screens())[0] as WindowScreen & { serial: number };
  expect(next.serial).toBe(serial);
  expect(next).toBe(ref.deref());
});
