/**
 * The `context` fixture: one isolated client of the app, holding its
 * `screen` and `agent`, and on an engine that addresses screens, every other
 * screen the app opened.
 */

import { isRegExp } from 'node:util/types';
import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreen } from '../engine/surface.ts';
import { expectationBrand } from '../internal/brands.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { guardKeyboard } from '../internal/keys.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { testPattern } from '../internal/regexp.ts';
import { POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Keyboard, Screen, ScreenMatcher, TestContext, TestWindowContext, WindowScreen } from '../types.ts';
import type { Context, ContextStorage } from '../types/context.ts';
import type { AppLifecycle } from './app.ts';
import { pinnedEngine, screenLifecycle } from './screen-lifecycle.ts';
import { redactOpening } from './redact-opening.ts';

/** What makes the contexts of one test beside its own, for `context.create()`. */
export interface ContextMaker {
  /** Takes what the test passed, unchecked: the maker refuses what is no `ContextOptions`. */
  create(options?: unknown): Promise<TestContext>;
}

/** What a context is built from. */
export interface ContextParts {
  readonly name: string;
  readonly target: string;
  /** The target's platform label. */
  readonly platform: string;
  /** The context's own `screen`: the built-in `screen` fixture. */
  readonly screen: OwnScreen;
  /** The context's `app`: the built-in `app` fixture, read on first access. */
  readonly app: () => App;
  /** The screen context whose engine names no screen, which every other screen's is made from. */
  readonly base: ScreenContext;
  /** The app lifecycle over the screen an engine names: each screen's captures and navigation, and the context's storage. */
  readonly lifecycle: (engine: LocatorEngine) => AppLifecycle;
  /** What the engine adds to the context (`EngineExtension.context`): a plain object, as `addMembers` copies own properties only. */
  readonly members?: (() => object) | undefined;
  /** What `context.metadata` reads (`EngineExtension.metadata`), read on each access. */
  readonly metadata?: (() => object | undefined) | undefined;
  /** What the engine gives each screen (`EngineExtension`'s `keyboard` and `screen`). */
  readonly screenExtension?: ScreenExtender | undefined;
}

/** What the engine gives one screen, each hook bound to that screen's steps. */
export interface ScreenExtension {
  /** The screen's `keyboard`, from core's (`EngineExtension.keyboard`). */
  readonly keyboard?: ((core: Keyboard) => Keyboard) | undefined;
  /** What the engine adds to the screen beside core's members (`EngineExtension.screen`). */
  readonly members?: ((screen: Screen) => object) | undefined;
}

/** Builds what the engine gives one screen: over that screen's context, and what the engine listed it as. */
export type ScreenExtender = (context: ScreenContext, info: EngineScreen) => ScreenExtension;

/** The context's own screen as `EngineExtension.screen` reads it: `FIRST_SCREEN` names it wherever it is. */
const PINNED_SCREEN: EngineScreen = { id: FIRST_SCREEN, title: '', focused: false, first: true };

/** What a context has where something owns its agent and its end (`ContextOwner`). */
export interface ContextOwnerParts<Created extends object = object> {
  /** `context.create()`: makes a sibling of the context, whichever context of its family it is called on. */
  readonly create: (options: unknown) => Promise<Created>;
  /** `context.close()`. */
  readonly close: () => Promise<void>;
  /** `context[Symbol.asyncDispose]()`: `close()`, or nothing on a test's own context, which closes with the test. */
  readonly dispose: () => Promise<void>;
  /** Read on first use: acquiring an agent checks its model, which a test that never names one must not pay for. */
  readonly agent: () => Agent;
}

/**
 * A context's own screen, pinned to the first one where the engine addresses
 * screens: a window screen there (`windowed`), a plain one elsewhere.
 */
export type OwnScreen =
  | { readonly windowed: false; readonly screen: Screen }
  | { readonly windowed: true; readonly screen: WindowScreen };

/**
 * Copies an engine's members onto a core object, refusing one that would
 * replace a core member except for screen navigation. Own properties only: `members` is a plain object
 * (`EngineExtension`), and what a prototype holds stays behind. An
 * expectation surface `expectable` attached comes along, so `expect()` of
 * the core object reaches it.
 */
export function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly string[] = []): T {
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(members))) {
    const navigation = what === 'screen' && (name === 'navigate' || name === 'back') && typeof descriptor.value === 'function';
    if ((!navigation && name in core) || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${name}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  const expectation = Object.getOwnPropertyDescriptor(members, expectationBrand);
  if (expectation !== undefined) Object.defineProperty(core, expectationBrand, expectation);
  return core;
}

/**
 * The window members of the screen `id` names over `context`, whose engine
 * addresses screens. `id` is an engine id, or `FIRST_SCREEN` for the pinned one.
 */
function windowMembers(context: ScreenContext, id: string): Omit<WindowScreen, keyof Screen> {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const find = async (readTitle = false): Promise<EngineScreen | undefined> => {
    // Only a title reads the named screen. A closed screen can still report isClosed() and accept close().
    const { screenId: _screen, ...operation } = engine.operation();
    const listed = await windows.list(readTitle ? { ...operation, screenId: id } : operation);
    return listed.find((each) => (id === FIRST_SCREEN ? each.first : each.id === id));
  };
  const { logs, errors } = steps.appLogs.streams({ owner: 'screen', screen: id, steps, session: engine.session });
  return {
    logs,
    errors,
    async title(): Promise<string> {
      try {
        const found = await find(true);
        if (found !== undefined) return found.title;
      } catch (cause) {
        throw translateEngineError(cause);
      }
      throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
    },
    isClosed: async (): Promise<boolean> => (await find()) === undefined,
    isActive: async (): Promise<boolean> => (await find())?.focused === true,
    activate: (): Promise<void> => steps.run('screen', 'screen.activate', '', () => windows.focus(id, engine.operation())),
    close: (): Promise<void> =>
      steps.run('screen', 'screen.close', '', async () => {
        // Engines refuse an id that names no open screen, and closing is idempotent everywhere else: a closed screen is already what was asked for.
        if ((await find()) === undefined) return;
        try {
          await windows.close(id, engine.operation());
        } catch (error) {
          // It closed between the listing and the call, by itself or through a second close().
          if ((await find()) !== undefined) throw error;
        }
      }),
  };
}

/**
 * The screen `info` names over `context`, composed once: the queries and
 * input with its keyboard, the lifecycle, `window` (the window members where
 * the engine addresses screens), and last what the engine adds, which may
 * specialize navigation.
 */
function buildScreen<Built extends Screen>(
  context: ScreenContext,
  info: EngineScreen,
  extender: ScreenExtender | undefined,
  lifecycle: (engine: LocatorEngine) => AppLifecycle,
  window: Omit<Built, keyof Screen>,
): Built {
  const extension = extender?.(context, info) ?? {};
  const core = createScreen(context);
  const screen = compose<Built>(
    core,
    extension.keyboard === undefined ? {} : { keyboard: guardKeyboard(extension.keyboard(core.keyboard)) },
    screenLifecycle(() => lifecycle(context.engine)),
    window,
  );
  return extension.members === undefined ? screen : addMembers(screen, extension.members(screen), 'screen');
}

/**
 * The own screen of the context over `pinned`, the screen context that names
 * the first screen where the engine addresses screens. What the engine gives
 * a screen is on it either way: a device's one screen has members too.
 */
export function ownScreen(pinned: ScreenContext, extender: ScreenExtender | undefined, lifecycle: (engine: LocatorEngine) => AppLifecycle): OwnScreen {
  if (!pinned.engine.session.windows.addressable) return { windowed: false, screen: buildScreen<Screen>(pinned, PINNED_SCREEN, extender, lifecycle, {}) };
  return { windowed: true, screen: buildScreen<WindowScreen>(pinned, PINNED_SCREEN, extender, lifecycle, windowMembers(pinned, FIRST_SCREEN)) };
}

const MATCHED = ['title', 'url'] as const satisfies readonly (keyof ScreenMatcher)[];

function matchesText(text: string | undefined, wanted: string | RegExp | undefined): boolean {
  if (wanted === undefined) return true;
  // A screen with no URL, as a desktop window, matches none.
  if (text === undefined) return false;
  return typeof wanted === 'string' ? text === wanted : testPattern(wanted.source, wanted.flags, text);
}

function matches(screen: EngineScreen, match: ScreenMatcher | undefined): boolean {
  return matchesText(screen.title, match?.title) && matchesText(screen.location, match?.url);
}

function checkMatcher(api: string, match: ScreenMatcher | undefined): void {
  rejectUnknownOptions(api, match, MATCHED);
  for (const name of MATCHED) {
    const wanted = match?.[name];
    // A RegExp of another realm, as a config loaded in its own context makes, is one too.
    if (wanted !== undefined && typeof wanted !== 'string' && !isRegExp(wanted)) {
      throw new TestError('INVALID_ARGUMENT', `${api} takes { title, url }, each a string or a RegExp`);
    }
  }
}

function describeMatcher(match: ScreenMatcher): string {
  return MATCHED.filter((name) => match[name] !== undefined)
    .map((name) => `${name} ${typeof match[name] === 'string' ? JSON.stringify(match[name]) : String(match[name])}`)
    .join(' and ');
}

/**
 * Every member core puts on a `context`, an owner's and the window ones
 * (`newScreen` where the engine opens screens) included: an engine's
 * members are every other name on it.
 */
export const CORE_CONTEXT_MEMBERS: ReadonlySet<string> = new Set<Exclude<keyof TestWindowContext, symbol> | 'newScreen'>([
  'name', 'target', 'platform', 'metadata', 'app', 'agent', 'screen', 'storage', 'create', 'close', 'screens', 'waitForScreen', 'newScreen',
]);

/** The members a context has only with an owner (`ContextOwnerParts`); an engine's member may take none of their names anywhere. */
export const OWNER_MEMBERS = ['agent', 'create', 'close'] as const satisfies readonly (keyof Context)[];

/** A context without the owner's members: what `e2e mcp` gives the code of a session attached to a held test. */
export type OwnerlessContext = Omit<TestContext, (typeof OWNER_MEMBERS)[number] | typeof Symbol.asyncDispose>;

/** One object with the properties of each of `parts`, getters kept as getters. */
function compose<T extends object>(...parts: readonly object[]): T {
  const built = {};
  for (const part of parts) Object.defineProperties(built, Object.getOwnPropertyDescriptors(part));
  return built as T;
}

/** The context's shared members. Storage targets the first screen. */
function baseMembers(parts: ContextParts): Pick<Context, 'platform' | 'metadata' | 'app' | 'screen' | 'storage'> {
  const lifecycle = parts.lifecycle(pinnedEngine(parts.base.engine));
  const storage: ContextStorage = {
    get: lifecycle.readStorage,
    set: lifecycle.writeStorage,
    clear: lifecycle.clear,
  };
  return {
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    get app() {
      return parts.app();
    },
    screen: parts.screen.screen,
    storage,
  };
}

/** The members only a test's contexts have: its `name` and its `target`. */
function testMembers(parts: ContextParts): Pick<TestContext, 'name' | 'target'> {
  return { name: parts.name, target: parts.target };
}

/** The members an owner gives a context: `agent`, `create`, `close`, and `Symbol.asyncDispose`. */
function ownerMembers<Created extends object>(owner: ContextOwnerParts<Created>): Pick<Context, 'agent' | 'close' | typeof Symbol.asyncDispose> & { create(options: unknown): Promise<Created> } {
  return {
    get agent() {
      return owner.agent();
    },
    create: (options) => owner.create(options),
    close: () => owner.close(),
    [Symbol.asyncDispose]: () => owner.dispose(),
  };
}

/** Builds the `context` fixture of an attempt something owns: a test, a hook, or an `e2e mcp` session. */
export function createContext(parts: ContextParts, owner: ContextOwnerParts<TestContext>): TestContext {
  return withEngineMembers(compose<TestContext>(testMembers(parts), baseMembers(parts), ownerMembers(owner), screensMembers(parts)), parts);
}

/** Each context `createLaunchedContext` built. */
const launchedContexts = new WeakSet<object>();

/** Whether `context` is one `createLaunchedContext` built: the `context` fixture of an attempt a `launched` owner holds. */
export function isLaunchedContext(context: object): context is Context {
  return launchedContexts.has(context);
}

/** Builds the context `launch()` returns, and each one its `create()` makes. */
export function createLaunchedContext(parts: ContextParts, owner: ContextOwnerParts<Context>): Context {
  const base = baseMembers(parts);
  const engine = base.storage;
  // No report stands between an engine's storage failure and the program, and its cause can carry the stored data: only a sanitized record crosses out.
  const storage: ContextStorage = {
    get: () => redactOpening(() => engine.get()),
    set: (data) => redactOpening(() => engine.set(data)),
    clear: () => redactOpening(() => engine.clear()),
  };
  const built = withEngineMembers(compose<Context>(base, { storage }, ownerMembers(owner), screensMembers(parts)), parts);
  launchedContexts.add(built);
  return built;
}

/** Builds a context with no owner, over a session another attempt holds: `e2e mcp`'s code on a held test. */
export function createSessionContext(parts: ContextParts): OwnerlessContext {
  return withEngineMembers(compose<OwnerlessContext>(testMembers(parts), baseMembers(parts), screensMembers(parts)), parts);
}

/** The fixtures the test's own context holds under the same names: an override of one from `test.extend()` is what the context holds too. */
export const HELD_FIXTURES = ['app', 'screen', 'agent'] as const satisfies readonly (keyof Context)[];

/** The values `test.extend()` overrides handed over for some of the fixtures a context holds, by name. */
export type HeldOverrides = Partial<Record<(typeof HELD_FIXTURES)[number], unknown>>;

/**
 * The test's own `context` holding `overrides` in place of the built-in
 * `app`, `screen`, and `agent`, so that `context.screen === screen` for code that
 * names both. Where the engine lists screens, an overridden `screen` is also
 * the first one `screens()` and `waitForScreen()` resolve with. Every other
 * member is the built-in context's own, so a context `create()` makes keeps
 * the fixtures of its own session.
 */
export function withHeldOverrides<Built extends object>(context: Built, overrides: HeldOverrides): Built {
  const view: Built = Object.defineProperties({} as Built, Object.getOwnPropertyDescriptors(context));
  for (const [name, value] of Object.entries(overrides)) Object.defineProperty(view, name, { enumerable: true, value });
  if (!Object.hasOwn(overrides, 'screen')) return view;
  const { screen: first, screens, waitForScreen } = context as Partial<{
    readonly screen: WindowScreen;
    screens(match?: ScreenMatcher): Promise<readonly WindowScreen[]>;
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen>;
  }>;
  const swap = (screen: WindowScreen): WindowScreen => (screen === first ? (overrides.screen as WindowScreen) : screen);
  if (screens !== undefined) {
    const listed = async (match?: ScreenMatcher): Promise<readonly WindowScreen[]> => (await screens(match)).map(swap);
    Object.defineProperty(view, 'screens', { enumerable: true, value: listed });
  }
  if (waitForScreen !== undefined) {
    // Not async: a call with wrong arguments throws as the built-in one does, before any promise.
    const waited = (what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> => waitForScreen(what, options).then(swap);
    Object.defineProperty(view, 'waitForScreen', { enumerable: true, value: waited });
  }
  return view;
}

/** Read when there is no engine metadata, so `context.metadata` is always an object. */
const NO_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

/** `context.metadata`: what the engine reports (`EngineExtension.metadata`), else an empty object. */
function metadataOf(parts: Pick<ContextParts, 'metadata'>): Readonly<Record<string, unknown>> {
  return (parts.metadata?.() as Readonly<Record<string, unknown>> | undefined) ?? NO_METADATA;
}

/** Adds the engine's own members to `context`, last, so none takes the name of a core one, the window members included. */
function withEngineMembers<Built extends object>(context: Built, parts: ContextParts): Built {
  return parts.members === undefined ? context : addMembers(context, parts.members(), 'context', [...CORE_CONTEXT_MEMBERS]);
}

/** The members a context has where the engine addresses screens: `screens()`, `waitForScreen()`, and `newScreen()` where it opens them; none elsewhere. */
function screensMembers(parts: ContextParts): Partial<Omit<TestWindowContext, keyof TestContext>> & { newScreen?: (url?: string) => Promise<WindowScreen> } {
  if (!parts.screen.windowed) return {};
  const { base } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;

  // The `screen` fixture is already a window screen: a test reads its members without naming `context`.
  const first = parts.screen.screen;
  // One object per screen for the whole attempt, so a test can compare the screens two calls gave.
  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    if (listed.first) return first;
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = buildScreen<WindowScreen>(screenContext, listed, parts.screenExtension, parts.lifecycle, windowMembers(screenContext, listed.id));
      held.set(listed.id, screen);
    }
    return screen;
  };

  return {
    async screens(match?: ScreenMatcher): Promise<readonly WindowScreen[]> {
      checkMatcher('context.screens', match);
      return (await windows.list(engine.operation())).filter((each) => matches(each, match)).map(screenOf);
    },
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> {
      const match = typeof what === 'function' ? undefined : what;
      if (typeof what !== 'function') {
        if (match === undefined || match === null || typeof match !== 'object') {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes the function that opens the screen, or { title, url } for one the app opens on its own');
        }
        checkMatcher('context.waitForScreen', match);
        if (MATCHED.every((name) => match[name] === undefined)) throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes a title or a url to wait for');
      }
      rejectUnknownOptions('context.waitForScreen', options, ['timeout']);
      return steps.run('screen', 'context.waitForScreen', '', async () => {
        const deadline = engine.deadline(options?.timeout);
        let wanted: (each: EngineScreen) => boolean;
        if (typeof what === 'function') {
          const before = new Set((await windows.list(engine.operationWithin(deadline))).map((each) => each.id));
          await what();
          wanted = (each) => !before.has(each.id);
        } else {
          wanted = (each) => matches(each, what);
        }
        let last: readonly EngineScreen[] = [];
        for (;;) {
          let cut: unknown;
          const listed = await windows.list(engine.operationWithin(deadline)).catch((error: unknown) => {
            // A listing that could not be read yet is this call still waiting, and at the deadline its cause: not a failure of its own.
            if (asEngineError(error)?.retryable !== true && deadline.remaining() > 0) throw error;
            cut = error;
            return undefined;
          });
          const found = listed?.find(wanted);
          if (found !== undefined) return screenOf(found);
          last = listed ?? last;
          if (deadline.remaining() <= 0) {
            throw new TestError(
              'ACTION_FAILED',
              match === undefined
                ? 'context.waitForScreen: no new screen was open in time; the trigger must open a tab or a window, and one that closes itself right after it opens is missed'
                : `context.waitForScreen: no screen with ${describeMatcher(match)} was open in time; open: ${last.map((each) => JSON.stringify(each.title)).join(', ') || 'none'}`,
              cut === undefined ? {} : { cause: cut },
            );
          }
          await sleep(Math.min(POLL_INTERVAL_MS, deadline.remaining()), engine.signal);
        }
      });
    },
    ...(windows.opens
      ? {
          newScreen: async (url?: string): Promise<WindowScreen> => {
            if (url !== undefined && typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', 'context.newScreen takes the URL to open, as a string, or nothing for a blank screen');
            const opened = await steps.run('screen', 'context.newScreen', '', async () => screenOf(await windows.open(engine.operation())));
            if (url === undefined) return opened;
            try {
              await opened.navigate(url);
            } catch (cause) {
              // A screen the caller never got back is closed here, or it stays open with nothing to close it.
              await opened.close().catch(() => undefined);
              throw cause;
            }
            return opened;
          },
        }
      : {}),
  };
}
