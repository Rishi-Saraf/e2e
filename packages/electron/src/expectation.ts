/**
 * `expect(context)` and `context.waitForURL`: conditions of the active
 * window polled against the assertion timeout, as `expect(context)` polls
 * a tab's on the web. Each failure reports the last read.
 */

import {
  describePattern,
  EngineError,
  matchesText,
  pollCondition,
  rejectUnknownOptions,
  TestError,
  toTextPattern,
  urlMatches,
  withTimeout,
  raceAbort,
  waitDeadline,
  type Deadline,
  type EngineCall,
  type EngineStepFactory,
  type Locator,
} from '@e2e-dev/core/engine';
import { timeoutOption } from './fixture-arguments.ts';
import type { ElectronExpectation } from './fixtures.ts';
import type { ElectronSurface } from './surface.ts';
import type { AppWindow } from './windows.ts';

/** One read of a poll: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the call its timeout belongs to, and the heading of its failure. */
interface PollCall {
  readonly api: string;
  readonly name: string;
  readonly negated: boolean;
}

export class WindowConditions {
  constructor(private readonly surface: ElectronSurface) {}

  /** Polls `read` until it matches, or fails with the last read once the step's budget (the assertion timeout, or `timeout`) is over. */
  private async poll(call: PollCall, label: string, read: (deadline: Deadline) => Promise<Sample>, engineCall: EngineCall): Promise<void> {
    const deadline = waitDeadline(engineCall.timeoutMs);
    let last: Sample | undefined;
    await raceAbort(() => pollCondition({
      deadline,
      signal: engineCall.signal,
      negated: call.negated,
      evaluate: async () => {
        try {
          last = await read(deadline);
        } catch (cause) {
          if (!this.passing(cause)) throw cause;
          // What the read before it saw stays what the failure reports: this one saw nothing.
          last = { matches: undefined, observed: last?.observed ?? 'nothing: the window was loading or closing' };
        }
        return last.matches;
      },
      onTimeout: (cause) =>
        new TestError('ASSERTION_FAILED', `${call.name} failed\nexpected: ${call.negated ? 'not ' : ''}${label}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
    }), engineCall.signal, call.name);
  }

  /**
   * Whether a failed read is one a wait goes on through: the document went
   * away under it (a navigation), or the window is closed or not there yet
   * while the app still runs. A read that hangs is the poll's own to judge.
   */
  private passing(cause: unknown): boolean {
    if (!(cause instanceof EngineError)) return false;
    return cause.retryable || (cause.code === 'INVALID_STATE' && this.surface.appRunning && !this.surface.shownCrashed);
  }

  private url(call: PollCall, expected: string | RegExp, options: { readonly ignoreCase?: boolean; readonly timeout?: number } | undefined, engineCall: EngineCall): Promise<void> {
    const ignoreCase = options?.ignoreCase;
    if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new TestError('INVALID_ARGUMENT', `${call.name} option ignoreCase must be a boolean`);
    const pattern = toTextPattern(expected);
    // An Electron target has no base URL, and the window's own moves with the wait: a relative string has nothing to resolve against.
    if (pattern.kind !== 'regexp' && !URL.canParse(pattern.value)) {
      throw new TestError('INVALID_ARGUMENT', `${call.name} takes an absolute URL or a RegExp, not ${JSON.stringify(pattern.value)}: an Electron app has no base URL to resolve it against`);
    }
    // Parsed once, on its own: `https:page` would resolve against a base of the same scheme, and the window's moves.
    const wanted = pattern.kind === 'regexp' ? expected : new URL(pattern.value).href;
    return this.poll(call, `URL ${String(wanted)}${ignoreCase === true ? ' (ignoring case)' : ''}`, () => {
      const url = this.surface.shownWindow().page.url();
      return Promise.resolve({ matches: urlMatches(url, wanted, String(wanted), ignoreCase), observed: `URL ${url}` });
    }, engineCall);
  }

  /** `context.waitForURL()`: the poll `expect(context).toHaveURL` runs. */
  waitForURL(expected: string | RegExp, options: { readonly timeout?: number } | undefined, engineCall: EngineCall): Promise<void> {
    rejectUnknownOptions('context.waitForURL', options, ['timeout']);
    return this.url({ api: 'context.waitForURL', name: 'context.waitForURL', negated: false }, expected, options, engineCall);
  }

  /**
   * The `expect(context)` matchers, or their negations, each an assertion
   * step whose budget is the assertion timeout, or its own `timeout`.
   */
  expectation(step: EngineStepFactory, negated = false): ElectronExpectation {
    const prefix = `expect.${negated ? 'not.' : ''}`;
    const call = (api: string): PollCall => ({ api, name: `${prefix}${api}`, negated });
    const assertion = <Args extends unknown[]>(api: string, label: (...args: Args) => string, run: (engineCall: EngineCall, ...args: Args) => Promise<void>): ((...args: Args) => Promise<void>) =>
      step<Args, void>({ name: `${prefix}${api}`, kind: 'assertion', label, timeout: (...args) => timeoutOption(args.at(-1)) ?? 'assertion' }, run);
    const timeoutOnly = (api: string, options: object | undefined): void => rejectUnknownOptions(`${prefix}${api}`, options, ['timeout']);
    let negation: ElectronExpectation | undefined;
    const negate = (): ElectronExpectation => (negation ??= this.expectation(step, !negated));
    return {
      get not() {
        return negate();
      },
      toHaveURL: assertion('toHaveURL', (expected: string | RegExp) => String(expected), (engineCall, expected: string | RegExp, options?: { readonly ignoreCase?: boolean; readonly timeout?: number }) => {
        rejectUnknownOptions(`${prefix}toHaveURL`, options, ['ignoreCase', 'timeout']);
        return this.url(call('toHaveURL'), expected, options, engineCall);
      }),
      toHaveTitle: assertion('toHaveTitle', (expected: string | RegExp) => String(expected), (engineCall, expected: string | RegExp, options?: { readonly timeout?: number }) => {
        timeoutOnly('toHaveTitle', options);
        const pattern = toTextPattern(expected, { exact: true });
        return this.poll(call('toHaveTitle'), `title ${describePattern(pattern)}`, async (deadline) => {
          const window = this.surface.shownWindow();
          const switched = whenInactive(this.surface, window);
          let title: string | undefined;
          try {
            // A slow read of a window that is no longer the active one is not waited for: the next poll reads the one that is.
            title = await Promise.race([this.surface.currentTitle(window, { ...engineCall, timeoutMs: deadline.remaining() }), switched.changed]);
          } finally {
            switched.stop();
          }
          // Another window became the active one while this one answered: its title is not the one asked about.
          if (title === undefined || !this.surface.isActiveWindow(window)) return { matches: undefined, observed: 'nothing: the active window changed' };
          return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
        }, engineCall);
      }),
      toHaveClass: assertion('toHaveClass', (_target: Locator, expected: string | RegExp) => String(expected), (engineCall, target: Locator, expected: string | RegExp, options?: { readonly timeout?: number }) => {
        timeoutOnly('toHaveClass', options);
        const pattern = toTextPattern(expected, { exact: true });
        return this.poll(call('toHaveClass'), `class ${describePattern(pattern)}`, async (deadline) => {
          let value: string | null | undefined;
          try {
            // A locator read takes the action timeout; the poll's deadline is the tighter bound.
            value = await withTimeout(readClass(target), deadline.remaining(), () => new EngineError('OPERATION_TIMEOUT', 'class read timed out', { retryable: false }));
          } catch (cause) {
            if ((cause as { readonly code?: unknown }).code === 'LOCATOR_NOT_FOUND') return { matches: undefined, observed: 'no node' };
            throw cause;
          }
          if (value === undefined) return { matches: undefined, observed: 'no node' };
          // An absent attribute is no class list at all, which '' does not match, as on the web.
          if (value === null) return { matches: false, observed: 'no class attribute' };
          return { matches: matchesText(value.trim().split(/\s+/).join(' '), pattern), observed: `class ${JSON.stringify(value)}` };
        }, engineCall);
      }),
    };
  }
}

/** How often a read of one window checks that the window is still the active one. */
const ACTIVE_CHECK_MS = 50;

/**
 * Resolves with undefined once `window` is no longer the active one, checked
 * every `ACTIVE_CHECK_MS` until `stop` is called. Nothing tells the surface
 * of the switch but its own reads, so it is sampled.
 */
function whenInactive(surface: ElectronSurface, window: AppWindow): { readonly changed: Promise<undefined>; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  const changed = new Promise<undefined>((resolve) => {
    timer = setInterval(() => {
      if (!surface.isActiveWindow(window)) resolve(undefined);
    }, ACTIVE_CHECK_MS);
  });
  return { changed, stop: () => clearInterval(timer) };
}

/**
 * The class attribute of one match, undefined while nothing matches. A read
 * waits for its match until the action timeout, so the poll samples absence
 * first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}
