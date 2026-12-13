/**
 * The `context` fixture: one isolated client of the app, holding its `app`,
 * `screen`, and `agent`, and on an engine that addresses screens, every other
 * screen the app opened.
 */

import { isRegExp } from 'node:util/types';
import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreen } from '../engine/surface.ts';
import { expectationBrand } from '../internal/brands.ts';
import { asEngineError, ConfigurationError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import { testPattern } from '../internal/regexp.ts';
import { POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Screen, ScreenMatcher, TestContext, TestWindowContext, WindowScreen } from '../types.ts';
import type { Context, ContextStorage, WindowScreens } from '../types/context.ts';

/** What makes the contexts of one test beside its own, for `context.create()`. */
export interface ContextMaker {
  /** Takes what the test passed, unchecked: the maker refuses what is no `ContextOptions`. */
  create(options: unknown): Promise<TestContext>;
}

/** What a context is built from. */
export interface ContextParts {
  readonly name: string;
  readonly target: string;
  /** The target's platform label. */
  readonly platform: string;
  readonly app: App;
  /** The context's own `screen`: the built-in `screen` fixture. */
  readonly screen: OwnScreen;
  /** The screen context whose engine names no screen, which every other screen's is made from. */
  readonly base: ScreenContext;
  /** What the engine adds to the context (`EngineExtension.context`): a plain object, as `addMembers` copies own properties only. */
  readonly members?: (() => object) | undefined;
  /** What `context.metadata` reads (`EngineExtension.metadata`), read on each access. */
  readonly metadata?: (() => object | undefined) | undefined;
  /** What the engine adds to a screen (`EngineExtension.screen`), over that screen's context. */
  readonly screenMembers?: ScreenMembers | undefined;
}

/** Builds what the engine adds to one window screen: the screen, its context, and what the engine listed it as. */
export type ScreenMembers = (screen: Screen, context: ScreenContext, info: EngineScreen) => object;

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
 * replace a core member. Own properties only: `members` is a plain object
 * (`EngineExtension`), and what a prototype holds stays behind. An
 * expectation surface `expectable` attached comes along, so `expect()` of
 * the core object reaches it.
 */
function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly string[] = []): T {
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(members))) {
    if (name in core || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${name}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  const expectation = Object.getOwnPropertyDescriptor(members, expectationBrand);
  if (expectation !== undefined) Object.defineProperty(core, expectationBrand, expectation);
  return core;
}

/**
 * A screen with the window members, over a screen context whose engine names
 * it. `id` is an engine id, or `FIRST_SCREEN` for the pinned one.
 */
function asWindowScreen(screen: Screen, context: ScreenContext, id: string): WindowScreen {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const find = async (): Promise<EngineScreen | undefined> =>
    (await windows.list(engine.operation())).find((each) => (id === FIRST_SCREEN ? each.first : each.id === id));
  return Object.assign(screen, {
    async title(): Promise<string> {
      const found = await find();
      if (found === undefined) throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
      return found.title;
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
  });
}

/** The window screen `info` lists over `context`, with what the engine adds to a screen. */
function windowScreen(context: ScreenContext, info: EngineScreen, members: ScreenMembers | undefined): WindowScreen {
  const built = asWindowScreen(createScreen(context), context, info.id);
  return members === undefined ? built : addMembers(built, members(built, context, info), 'screen');
}

/** The own screen of the context over `pinned`, the screen context that names the first screen where the engine addresses screens. */
export function ownScreen(pinned: ScreenContext, members: ScreenMembers | undefined): OwnScreen {
  return pinned.engine.session.windows.addressable
    ? { windowed: true, screen: windowScreen(pinned, PINNED_SCREEN, members) }
    : { windowed: false, screen: createScreen(pinned) };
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
  'name', 'target', 'platform', 'metadata', 'app', 'agent', 'screen', 'create', 'close', 'screens', 'waitForScreen', 'newScreen',
]);

/** The members a context has only with an owner (`ContextOwnerParts`); an engine's member may take none of their names anywhere. */
export const OWNER_MEMBERS = ['agent', 'create', 'close'] as const satisfies readonly (keyof Context)[];

/** A context without the owner's members: what `e2e mcp` gives the code of a session attached to a held test. */
export type OwnerlessContext = Omit<TestContext, (typeof OWNER_MEMBERS)[number] | typeof Symbol.asyncDispose>;

/** The actions an owner gives a context. The agent stays lazy on the context itself. */
function ownerActions<Created extends object>(owner: ContextOwnerParts<Created>): Pick<Context, 'close' | typeof Symbol.asyncDispose> & { create(options: unknown): Promise<Created> } {
  return {
    create: (options) => owner.create(options),
    close: () => owner.close(),
    [Symbol.asyncDispose]: () => owner.dispose(),
  };
}

/** Builds the `context` fixture of an attempt something owns: a test, a hook, or an `e2e mcp` session. */
export function createContext(parts: ContextParts, owner: ContextOwnerParts<TestContext>): TestContext {
  const context = {
    name: parts.name,
    target: parts.target,
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    app: parts.app,
    screen: parts.screen.screen,
    get agent() {
      return owner.agent();
    },
    ...ownerActions(owner),
  };
  return withScreens(context, parts);
}

/** Each context `createLaunchedContext` built. */
const launchedContexts = new WeakSet<object>();

/** Whether `context` is one `createLaunchedContext` built: the `context` fixture of an attempt a `launched` owner holds. */
export function isLaunchedContext(context: object): context is Context {
  return launchedContexts.has(context);
}

/** Builds the context `launch()` returns, and each one its `create()` makes. */
export function createLaunchedContext(parts: Omit<ContextParts, 'name' | 'target'>, owner: ContextOwnerParts<Context>, storage: ContextStorage): Context {
  const context = {
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    app: parts.app,
    screen: parts.screen.screen,
    storage,
    get agent() {
      return owner.agent();
    },
    ...ownerActions(owner),
  };
  const built = withScreens(context, parts);
  launchedContexts.add(built);
  return built;
}

/** The fixtures the test's own context holds under the same names: an override of one from `test.extend()` is what the context holds too. */
export const HELD_FIXTURES = ['app', 'screen', 'agent'] as const satisfies readonly (keyof Context)[];

/** The values `test.extend()` overrides handed over for some of the fixtures a context holds, by name. */
export type HeldOverrides = Partial<Record<(typeof HELD_FIXTURES)[number], unknown>>;

/**
 * The test's own `context` holding `overrides` in place of the built-in
 * `app`, `screen`, and `agent`, so that `context.app === app` for code that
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

/** Builds the `context` of a session a `launch()` host opens. */
export function createSessionContext(parts: ContextParts): OwnerlessContext {
  const context: OwnerlessContext = {
    name: parts.name,
    target: parts.target,
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    app: parts.app,
    screen: parts.screen.screen,
  };
  return withScreens(context, parts);
}

/** Read when there is no engine metadata, so `context.metadata` is always an object. */
const NO_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

/** `context.metadata`: what the engine reports (`EngineExtension.metadata`), else an empty object. */
function metadataOf(parts: Pick<ContextParts, 'metadata'>): Readonly<Record<string, unknown>> {
  return (parts.metadata?.() as Readonly<Record<string, unknown>> | undefined) ?? NO_METADATA;
}

/** Adds to `context` what its engine gives it: the other screens where the engine addresses screens, and the engine's own members. */
function withScreens<Built extends object>(context: Built, parts: Omit<ContextParts, 'name' | 'target'>): Built {
  const { base } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;
  // Last, so an engine member cannot take the name of any core one, the window members included.
  const withOwn = <T extends object>(built: T): T => (parts.members === undefined ? built : addMembers(built, parts.members(), 'context', OWNER_MEMBERS));
  if (!parts.screen.windowed) return withOwn(context);

  // The `screen` fixture is already a window screen: a test reads its members without naming `context`.
  const first = parts.screen.screen;
  // One object per screen for the whole attempt, so a test can compare the screens two calls gave.
  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    if (listed.first) return first;
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = windowScreen(screenContext, listed, parts.screenMembers);
      held.set(listed.id, screen);
    }
    return screen;
  };

  const windowed = {
    screen: first,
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
          newScreen: (): Promise<WindowScreen> =>
            steps.run('screen', 'context.newScreen', '', async () => screenOf(await windows.open(engine.operation()))),
        }
      : {}),
  } satisfies WindowScreens<WindowScreen> & { readonly screen: WindowScreen };
  return withOwn(Object.assign(context, windowed));
}
