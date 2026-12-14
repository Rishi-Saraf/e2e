/**
 * What every `screen` of a bidi target adds, on the tab the screen names
 * whichever one is shown: `url`, `evaluate`, its history, keys, and mouse,
 * and `locator` and `frameLocator`, the engine's own queries on it. Also
 * the step helpers `context`'s members build with.
 */

import {
  timeoutOption,
  ConfigurationError,
  customLocator,
  isSecret,
  keyLabel,
  rejectUnknownOptions,
  resolveNavigationUrl,
  scopeScreen,
  TestError,
  validateJsonValue,
  type EngineApp,
  type EngineCall,
  type EngineStepFactory,
  type Expectable,
  type JsonValue,
  type Locator,
  type LocatorExpression,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { unsupported } from './errors.ts';
import { decodeEvaluation, evaluationDeclaration, localValue, pageFunctionSource } from './evaluation.ts';
import type { BidiExpectation, BidiKeyboard, BidiScreenMembers, FrameScreen } from './fixtures.ts';
import { hasKey } from './input.ts';
import type { BidiSurface } from './surface.ts';
import type { Tab } from './tab.ts';

type Options = { timeout?: number } | undefined;

/** Resolves a URL a test wrote against the app's: relative to `app.url` on the run's port, refused for a scheme the harness refuses. */
export function urlResolver(app: EngineApp): (url: string) => string {
  return (url) => resolveNavigationUrl(url, app.base).url;
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  return selector;
}

/** The page members of one screen, on that screen's tab whichever one is shown: its page calls, history, mouse, and selector queries. */
export function screenMembers(surface: BidiSurface, screen: ScreenScope, step: EngineStepFactory): Omit<BidiScreenMembers, 'keyboard' | 'waitForURL' | keyof Expectable<BidiExpectation>> {
  /** A history step of the call's tab: the navigation budget unless its options name one. */
  const history = (name: 'reload' | 'forward', run: (tab: Tab, call: EngineCall) => Promise<void>) =>
    step<[options?: Options], void>({ name: `screen.${name}`, timeout: (options) => timeoutOption(options) ?? 'navigation' }, async (call, options) => {
      rejectUnknownOptions(`screen.${name}`, options, ['timeout']);
      await run(surface.tabFor(call), call);
    });
  const point = (method: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `screen.mouse.${method} takes two numbers`);
  };
  const mouse = <Args extends unknown[]>(name: string, send: (tab: Tab, budget: Budget, ...args: Args) => Promise<void>) => tabInput<Args>(surface, step, `mouse.${name}`, undefined, send);
  return {
    url: currentUrl(surface, step, 'screen.url'),
    evaluate: evaluation(surface, step, 'screen.evaluate'),
    reload: history('reload', (tab, call) => surface.reload(tab, call)),
    forward: history('forward', (tab, call) => surface.traverse(tab, 1, call)),
    mouse: {
      move: mouse('move', (tab, budget, x: number, y: number) => {
        point('move(x, y)', x, y);
        return budget.send(() => tab.mouse.move(x, y));
      }),
      wheel: mouse('wheel', async (tab, budget, deltaX: number, deltaY: number) => {
        point('wheel(deltaX, deltaY)', deltaX, deltaY);
        await tab.syncWheelFrame(budget);
        return budget.send(() => tab.mouse.wheel(deltaX, deltaY));
      }),
      down: mouse<[]>('down', (tab, budget) => budget.send(() => tab.mouse.down())),
      up: mouse<[]>('up', (tab, budget) => budget.send(() => tab.mouse.up())),
    },
    locator: (selector: string, options?: { within?: Locator }) => {
      const valid = requireSelector('screen.locator', selector);
      rejectUnknownOptions('screen.locator', options, ['within'], 'INVALID_LOCATOR');
      return customLocator(screen, { kind: 'custom', type: 'selector', value: valid }, { within: options?.within, api: 'screen.locator({ within })' });
    },
    frameLocator: (selector) => frameScreen(screen, [requireSelector('screen.frameLocator', selector)]),
  };
}

/** A read of the URL of the tab the call names, recorded as `screen.url`. */
function currentUrl(surface: BidiSurface, step: EngineStepFactory, api: string): () => Promise<string> {
  return step({ name: api }, async (call) => await surface.currentUrl(surface.tabFor(call), call));
}

/** Trusted test code evaluated in the tab the call names, recorded as `api`: `screen.evaluate`, or `context.evaluate` for the shown tab. */
function evaluation(surface: BidiSurface, step: EngineStepFactory, api: string): BidiScreenMembers['evaluate'] {
  return step({ name: api }, async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
    if (typeof fn !== 'string' && typeof fn !== 'function') throw new TestError('INVALID_ARGUMENT', `${api} takes a function or a string expression`);
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', `${api} cannot take a secret as its argument: fill it into a field with locator.fill`);
    const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
    validateJsonValue(arg, 'evaluate argument');
    const declaration = evaluationDeclaration(source, arg !== undefined);
    const report = await surface.evaluate(surface.tabFor(call), declaration, localValue(arg), call, api);
    return decodeEvaluation(report) as JsonValue;
  }) as BidiScreenMembers['evaluate'];
}

/** One keyboard or mouse step of a screen: input to the call's tab, in turn with the gestures before it. */
function tabInput<Args extends unknown[]>(
  surface: BidiSurface,
  step: EngineStepFactory,
  name: string,
  label: ((...args: Args) => string) | undefined,
  send: (tab: Tab, budget: Budget, ...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return step<Args, void>({ name: `screen.${name}`, ...(label === undefined ? {} : { label }) }, (call, ...args) => surface.input(name, (tab, budget) => send(tab, budget, ...args), call));
}

/** A screen's `keyboard`: the browser's keys, sent to that screen's tab for whatever holds focus there. None takes a secret. */
export function screenKeyboard(surface: BidiSurface, step: EngineStepFactory): BidiKeyboard {
  const plainText = (value: unknown, method: string): string => {
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
    return value;
  };
  const keyName = (value: unknown, method: string): string => {
    const name = plainText(value, method);
    if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
    return name;
  };
  return {
    press: step<[key: string, options?: Options], void>({ name: 'screen.keyboard.press', label: keyLabel, timeout: (_key, options) => timeoutOption(options) }, async (call, key, options) => {
      const pressed = plainText(key, 'press');
      rejectUnknownOptions('screen.keyboard.press', options, ['timeout']);
      await surface.pressKey(pressed, call);
    }),
    down: tabInput(surface, step, 'keyboard.down', (key: string) => keyLabel(key), (tab, budget, key) => {
      const name = keyName(key, 'down');
      return budget.send(() => tab.keyboard.down(name));
    }),
    up: tabInput(surface, step, 'keyboard.up', (key: string) => keyLabel(key), (tab, budget, key) => {
      const name = keyName(key, 'up');
      return budget.send(() => tab.keyboard.up(name));
    }),
    type: step<[text: string, options?: Options], void>(
      { name: 'screen.keyboard.type', label: (text) => `${typeof text === 'string' ? [...text].length : 0} chars`, timeout: (_text, options) => timeoutOption(options) },
      async (call, text, options) => {
        const typed = plainText(text, 'type');
        rejectUnknownOptions('screen.keyboard.type', options, ['timeout']);
        await surface.input('keyboard.type', (tab, budget) => budget.send(() => tab.keyboard.type(typed)), call);
      },
    ),
  };
}

/**
 * The scope for the innermost of `frames` (outermost first). Every query and
 * both escape hatches compile through the same `frame` chain, so a `locator`
 * inside it resolves against the innermost document.
 */
function frameScreen(screen: ScreenScope, frames: readonly string[]): FrameScreen {
  const wrap = (expression: LocatorExpression): LocatorExpression => frames.reduceRight<LocatorExpression>((source, selector) => ({ kind: 'custom', type: 'frame', value: selector, source }), expression);
  const scoped = scopeScreen(screen, (expression) => {
    const wrapped = wrap(expression);
    // `frames` is never empty, so the outermost part is a frame node.
    if (wrapped.kind !== 'custom') throw new TestError('INVALID_LOCATOR', 'frameLocator() requires a selector');
    return wrapped;
  });
  return Object.assign(scoped, {
    locator: (selector: string, options?: unknown) => {
      if (options !== undefined) {
        throw new TestError(
          'INVALID_LOCATOR',
          'locator() on a frameLocator takes no options; to run a selector inside a locator in the frame, use screen.locator(selector, { within })',
        );
      }
      return customLocator(scoped, { kind: 'custom', type: 'selector', value: requireSelector('locator', selector) });
    },
    frameLocator: (selector: string) => frameScreen(screen, [...frames, requireSelector('frameLocator', selector)]),
  });
}

/** Whether a value is a secret handle or holds one in an array or a plain object, at any depth. */
function holdsSecret(value: unknown, seen = new Set<unknown>()): boolean {
  if (isSecret(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).some((item) => holdsSecret(item, seen));
}
