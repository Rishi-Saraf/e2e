/**
 * Compile-time assertions on `defineEngine` inference. Never executed: `tsc`
 * (the package `typecheck` script) is the test, and every `@ts-expect-error`
 * below must stay necessary.
 */

import { launch, type App, type Context } from '../../src/core/index.ts';
import { defineEngine, type EngineCall, type EngineExtension, type EngineHandle } from '../../src/engine/index.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

type InstallExtension = EngineExtension<{}, {}, {}, {}, false, App & { install(): Promise<void> }>;
// @ts-expect-error An engine advertising install must supply it.
const incomplete: InstallExtension = { app: {} };
// @ts-expect-error An engine advertising install cannot omit the app extension.
const missing: InstallExtension = {};
void [incomplete, missing];

interface Lease {
  readonly endpoint: string;
}

// `prepare` present: `WorkerData` comes from its `workers`, `Extension` from what the opened handle's `extend` returns.
const prepared = defineEngine({
  name: 'typed',
  version: '1.0.0',
  platform: 'web',
  prepare: async (): Promise<{ readonly workers: readonly Lease[] }> => ({ workers: [{ endpoint: 'ws://lease' }] }),
  async start({ worker }) {
    assertType<Equal<typeof worker, Lease | undefined>>();
    return {
      open: async () => ({
        async back(call: EngineCall) {
          assertType<Equal<typeof call, EngineCall>>();
        },
        extend: () => ({ context: { pageName: (): string => 'p' } }),
        dispose: async () => undefined,
      }),
      dispose: async () => undefined,
    };
  },
});
assertType<Equal<typeof prepared, EngineHandle<Lease, 'web', { context: { pageName: () => string } }>>>();

// `prepare` omitted: there is no worker entry to read.
const bare = defineEngine({
  name: 'bare',
  version: '1.0.0',
  platform: 'ios',
  async start({ worker }) {
    assertType<Equal<typeof worker, undefined>>();
    return { open: async () => ({ openApp: async () => undefined, dispose: async () => undefined }), dispose: async () => undefined };
  },
});
assertType<Equal<typeof bare, EngineHandle<undefined, 'ios'>>>();

// Any engine is an erased `EngineHandle`, as a target's `engine` holds it.
const erased: readonly EngineHandle[] = [prepared, bare];
void erased;

const browserEngine = defineEngine({
  name: 'aliased',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({
    open: async () => ({
      extend: () => ({ context: { title: (): string => 't', other: 1 }, metadata: { browser: 'toy' }, aliases: { browser: { title: (): string => 't' } } }),
      dispose: async () => undefined,
    }),
    dispose: async () => undefined,
  }),
});

// `launch` types the context it opens with the members the engine adds, flat, its platform, and its metadata.
export async function launched(): Promise<void> {
  const context = await launch(prepared);
  assertType<Equal<typeof context, Context<typeof prepared>>>();
  const plain: Context = context;
  // @ts-expect-error contexts cannot launch peers
  await plain.create();
  await launch(prepared, { storage: await plain.storage.get() });
  // @ts-expect-error a program has no saved test session
  await launch(prepared, { name: 'reviewer', session: 'signed-in' });
  // @ts-expect-error a program runs without a target
  void plain.target;
  assertType<Equal<ReturnType<typeof context.pageName>, string>>();
  assertType<Equal<typeof context.platform, 'web'>>();
  // @ts-expect-error: the engine adds no such member
  context.missing();
  const sibling = await launch(prepared, { name: 'peer' });
  assertType<Equal<ReturnType<typeof sibling.pageName>, string>>();
  const aliased = await launch(browserEngine);
  assertType<Equal<ReturnType<typeof aliased.title>, string>>();
  assertType<Equal<typeof aliased.metadata.browser, string>>();
  // @ts-expect-error: a deprecated alias is a test fixture only, never on a launched context
  void aliased.browser;
  // @ts-expect-error: a launched context has no test-only name
  void aliased.name;
  await aliased.app.open();
  // @ts-expect-error: restart is an option on app.open()
  await aliased.app.restart();
  await aliased.screen.navigate('/');
  await aliased.storage.clear();
  await aliased.app.close();
  await aliased.close();
}

defineEngine({
  name: 'broken',
  version: '1.0.0',
  platform: 'web',
  // @ts-expect-error: a handle's operation takes no handle, so `EngineCall` is its only parameter
  start: async () => ({
    open: async () => ({ back: async (_handle: string, _call: EngineCall) => undefined, dispose: async () => undefined }),
    dispose: async () => undefined,
  }),
});

defineEngine({
  name: 'contract1',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
  // @ts-expect-error: operations are members of the handle `worker.open()` returns, not of the engine
  back: async () => undefined,
});
