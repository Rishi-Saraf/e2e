/**
 * Compile-time assertions on `defineEngine` inference. Never executed: `tsc`
 * (the package `typecheck` script) is the test, and every `@ts-expect-error`
 * below must stay necessary.
 */

import { launch, prepare, type App, type Context, type SupportsMultipleContexts, type WindowScreen } from '../../src/core/index.ts';
import {
  defineEngine,
  type ContextBase,
  type Engine,
  type EngineCall,
  type EngineExtension,
  type EngineExtensionOf,
  type EngineStepFactory,
  type EngineScreens,
  type EngineSessionHandle,
  type WindowScreens,
} from '../../src/engine/index.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

type InstallExtension = EngineExtensionOf<ContextBase & { app: App & { install(): Promise<void> } }>;
// @ts-expect-error An engine advertising install must supply it.
const incomplete: InstallExtension = { app: {} };
// @ts-expect-error An engine advertising install cannot omit the app extension.
const missing: InstallExtension = {};
type PrintScreen = ContextBase['screen'] & { print(): Promise<void> };
type PrintExtension = EngineExtensionOf<ContextBase & { screen: PrintScreen }>;
// @ts-expect-error An engine advertising print must provide a screen extension.
const missingScreen: PrintExtension = {};
// @ts-expect-error The extension must supply print on every screen.
const wrongScreen: PrintExtension = { screen: () => ({}) };
type CustomKeyboard = PrintScreen['keyboard'] & { eject(): Promise<void> };
// @ts-expect-error An engine advertising extra keys must implement its keyboard hook.
const missingKeys: EngineExtensionOf<ContextBase & { screen: PrintScreen & { keyboard: CustomKeyboard } }> = { screen: () => ({ print: async () => undefined }) };
// @ts-expect-error Optional metadata fields still require a metadata object.
const missingMetadata: EngineExtensionOf<ContextBase & { metadata: { version?: string } }> = {};
const asExtension = <C extends ContextBase>(hooks: EngineExtensionOf<C>): EngineExtension => hooks;
asExtension<ContextBase & { metadata: { version?: string } }>({ metadata: {} });
type ContextMethodExtension = EngineExtensionOf<ContextBase & { ping(): Promise<void> }>;
// @ts-expect-error An engine advertising extra context methods must provide a context hook.
const missingContext: ContextMethodExtension = {};

// Core provides WindowScreens, newScreen, and WindowScreen members on windowed contexts.
interface WindowedContext extends ContextBase<'win', { driver: string }>, WindowScreens<WindowScreen> {
  readonly screen: WindowScreen;
  newScreen(url?: string): Promise<WindowScreen>;
}
type WindowedExtension = EngineExtensionOf<WindowedContext, false>;
const windowedExtension: WindowedExtension = { metadata: { driver: '1' } };
assertType<Equal<SupportsMultipleContexts<Engine<undefined, 'win', WindowedExtension>>, false>>();
assertType<Equal<SupportsMultipleContexts<Engine<undefined, 'win', EngineExtensionOf<WindowedContext>>>, true>>();

type Tabs = ContextBase & WindowScreens<WindowScreen> & { newScreen(): Promise<WindowScreen> };
declare const listed: EngineScreens;
declare const observed: NonNullable<EngineSessionHandle['observe']>;
const dispose = async () => undefined;
// @ts-expect-error A runtime is required even if a tabbed context adds no custom hooks.
defineEngine<undefined, 'win', EngineExtensionOf<Tabs>>({ name: 'win', version: '1', platform: 'win' });
// @ts-expect-error Listing windows alone cannot implement newScreen.
const noOpen: EngineSessionHandle<EngineExtensionOf<Tabs>> = { observe: observed, screens: listed, dispose };
void noOpen;
type WithUrl = EngineExtensionOf<ContextBase & { screen: WindowScreen & { url(): Promise<string> } }>;
// @ts-expect-error A context declaring screen.url() needs screens.url on every handle.
const noUrl: EngineSessionHandle<WithUrl> = { observe: observed, screens: listed, dispose };
const withUrl: EngineSessionHandle<WithUrl> = { observe: observed, screens: { ...listed, url: async () => 'about:blank' }, dispose };
void [noUrl, withUrl];
const listOnly = defineEngine({
  name: 'windows', version: '1', platform: 'win',
  start: async () => ({ launch: async () => ({ observe: observed, screens: listed, dispose }), dispose }),
});
declare const tabs: Required<EngineScreens>;
const tabbed = defineEngine({
  name: 'tabs', version: '1', platform: 'win',
  start: async () => ({ launch: async () => ({ observe: observed, screens: tabs, dispose }), dispose }),
});
declare const windows: Context<typeof listOnly>;
declare const pages: Context<typeof tabbed>;
void windows.screens();
// @ts-expect-error The handle does not guarantee opening new windows.
void windows.newScreen();
void pages.newScreen();
void pages.screen.url();
void pages.newScreen().then((screen) => screen.url());
// @ts-expect-error Listing windows alone does not supply URL reads.
void windows.screen.url();

// Windowed screen extensions still require extra screen members and custom keyboard hooks with contextual param types.
interface CustomWindowScreen extends WindowScreen {
  readonly keyboard: CustomKeyboard;
  print(): Promise<void>;
}
type CustomWindowExtension = EngineExtensionOf<ContextBase & WindowScreens<CustomWindowScreen> & { readonly screen: CustomWindowScreen }>;
const customWindowHooks: CustomWindowExtension = {
  screen: (screen, step) => {
    assertType<Equal<typeof screen, ContextBase['screen']>>();
    assertType<Equal<typeof step, EngineStepFactory>>();
    return { print: async () => undefined };
  },
  keyboard: (core, step) => {
    assertType<Equal<typeof step, EngineStepFactory>>();
    return { ...core, eject: async () => undefined };
  },
};

// @ts-expect-error Non-windowed screens do not inherit WindowScreen members from core.
const missingTitle: EngineExtensionOf<ContextBase & { screen: ContextBase['screen'] & { title(): Promise<string> } }> = {};

// A context with no extra members needs no runtime.
defineEngine<undefined, 'plain', EngineExtensionOf<ContextBase>>({ name: 'plain', version: '1', platform: 'plain' });

void [missingMetadata, missingContext, windowedExtension, customWindowHooks, missingTitle, incomplete, missing, missingScreen, wrongScreen, missingKeys];

// @ts-expect-error A declared context extension needs a runtime.
defineEngine<undefined, 'printer', PrintExtension>({ name: 'printer', version: '1', platform: 'printer' });
defineEngine<undefined, 'printer', PrintExtension>({
  name: 'printer', version: '1', platform: 'printer',
  // @ts-expect-error Handles must supply the declared extension.
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
});

interface Lease {
  readonly endpoint: string;
}

// `provision` present: `Resource` comes from its `resources`, `Extension` from what the opened handle's `extend` returns.
const prepared = defineEngine({
  name: 'typed',
  version: '1.0.0',
  platform: 'web',
  provision: async (): Promise<{ readonly resources: readonly Lease[] }> => ({ resources: [{ endpoint: 'ws://lease' }] }),
  async start({ resource }) {
    assertType<Equal<typeof resource, Lease | undefined>>();
    return {
      launch: async () => ({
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
void (prepared satisfies Engine<Lease, 'web', { context: { pageName: () => string } }>);
declare const preparedContext: Context<typeof prepared>;
assertType<Equal<typeof preparedContext.pageName, () => string>>();

// `provision` omitted: there is no resource entry to read.
const bare = defineEngine({
  name: 'bare',
  version: '1.0.0',
  platform: 'ios',
  async start({ resource }) {
    assertType<Equal<typeof resource, undefined>>();
    return { launch: async () => ({ openApp: async () => undefined, dispose: async () => undefined }), dispose: async () => undefined };
  },
});
void (bare satisfies Engine<undefined, 'ios'>);

// Any engine is an erased `Engine`, as a target's `engine` holds it.
const erased: readonly Engine[] = [prepared, bare];
void erased;

const browserEngine = defineEngine({
  name: 'webContext',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({
    launch: async () => ({
      extend: () => ({ context: { title: (): string => 't', other: 1 }, metadata: { browser: 'toy' } }),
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
  // @ts-expect-error only a prepared engine can open more clients
  await plain.create();
  // @ts-expect-error a program has no saved test session
  await launch(prepared, { name: 'reviewer', session: 'signed-in' });
  // @ts-expect-error a program runs without a target
  void plain.target;
  assertType<Equal<ReturnType<typeof context.pageName>, string>>();
  assertType<Equal<typeof context.platform, 'web'>>();
  // @ts-expect-error: the engine adds no such member
  context.missing();
  await using shared = prepare(prepared);
  const sibling = await launch(shared, { storage: await plain.storage.get() });
  assertType<Equal<ReturnType<typeof sibling.pageName>, string>>();
  const webContext = await launch(browserEngine);
  assertType<Equal<ReturnType<typeof webContext.title>, string>>();
  assertType<Equal<typeof webContext.metadata.browser, string>>();
  // @ts-expect-error: browser is a metadata field
  void webContext.browser;
  // @ts-expect-error: a launched context has no test-only name
  void webContext.name;
  await webContext.app.open();
  // @ts-expect-error: restart is an option on app.open()
  await webContext.app.restart();
  await webContext.screen.navigate('/');
  await webContext.storage.clear();
  await webContext.app.close();
  await webContext.dispose();
}

defineEngine({
  name: 'broken',
  version: '1.0.0',
  platform: 'web',
  // @ts-expect-error: a handle's operation takes no handle, so `EngineCall` is its only parameter
  start: async () => ({
    launch: async () => ({ back: async (_handle: string, _call: EngineCall) => undefined, dispose: async () => undefined }),
    dispose: async () => undefined,
  }),
});

defineEngine({
  name: 'contract1',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
  // @ts-expect-error: operations are members of the handle `runtime.open()` returns, not of the engine
  back: async () => undefined,
});
