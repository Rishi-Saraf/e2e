/** Screen assertions and URL waits poll the named window and report the last read. */

import {
  timeoutOption,
  assertScreenLocator,
  type ScreenScope,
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
import type { ElectronExpectation } from './fixtures.ts';
import type { ElectronSurface } from './surface.ts';

/** One read of a poll: whether the condition holds (undefined: nothing to read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** What names one poll: the call its timeout belongs to, and the heading of its failure. */
interface PollCall {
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
          if (!this.passing(cause, engineCall.screenId)) throw cause;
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
  private passing(cause: unknown, screen: string | undefined): boolean {
    if (!(cause instanceof EngineError)) return false;
    return cause.retryable || (cause.code === 'INVALID_STATE' && this.surface.appRunning && !this.surface.screenCrashed(screen));
  }

  private url(
    call: PollCall,
    expected: string | RegExp,
    options: { readonly ignoreCase?: boolean; readonly timeout?: number } | undefined,
    engineCall: EngineCall,
  ): Promise<void> {
    const ignoreCase = options?.ignoreCase;
    const wanted = wantedUrl(call.name, expected, options);
    return this.poll(call, `URL ${String(wanted)}${ignoreCase === true ? ' (ignoring case)' : ''}`, () => {
      const url = this.surface.waitedScreenWindow(engineCall.screenId).page.url();
      return Promise.resolve({ matches: urlMatches(url, wanted, String(wanted), ignoreCase), observed: `URL ${url}` });
    }, engineCall);
  }

  /** Wait for this screen's URL using the same poll as `expect(screen).toHaveURL()`. */
  async waitForURL(expected: string | RegExp, options: { readonly timeout?: number } | undefined, engineCall: EngineCall): Promise<void> {
    const name = 'screen.waitForURL';
    rejectUnknownOptions(name, options, ['timeout']);
    await this.url({ name, negated: false }, expected, options, engineCall);
  }

  /** Each matcher records an assertion step on this screen. */
  expectation(step: EngineStepFactory, screen: ScreenScope, negated = false): ElectronExpectation {
    const prefix = `expect.${negated ? 'not.' : ''}`;
    const call = (api: string): PollCall => ({ name: `${prefix}${api}`, negated });
    const assertion = <Args extends unknown[]>(api: string, label: (...args: Args) => string, run: (engineCall: EngineCall, ...args: Args) => Promise<void>): ((...args: Args) => Promise<void>) =>
      step<Args, void>({ name: `${prefix}${api}`, kind: 'assertion', label, timeout: (...args) => timeoutOption(args.at(-1)) ?? 'assertion' }, run);
    const timeoutOnly = (api: string, options: object | undefined): void => rejectUnknownOptions(`${prefix}${api}`, options, ['timeout']);
    let negation: ElectronExpectation | undefined;
    const negate = (): ElectronExpectation => (negation ??= this.expectation(step, screen, !negated));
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
          const window = this.surface.waitedScreenWindow(engineCall.screenId);
          const title = await this.surface.currentTitle(window, { ...engineCall, timeoutMs: deadline.remaining() });
          return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
        }, engineCall);
      }),
      toHaveClass: assertion('toHaveClass', (_target: Locator, expected: string | RegExp) => String(expected), (engineCall, target: Locator, expected: string | RegExp, options?: { readonly timeout?: number }) => {
        timeoutOnly('toHaveClass', options);
        assertScreenLocator(screen, target, 'expect(screen).toHaveClass');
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

/**
 * The class attribute of one match, undefined while nothing matches. A read
 * waits for its match until the action timeout, so the poll samples absence
 * first: a node that never arrives stays an assertion failure.
 */
async function readClass(target: Locator): Promise<string | null | undefined> {
  if ((await target.count()) === 0) return undefined;
  return target.getAttribute('class');
}

/** The URL a URL condition named `name` waits for: a RegExp as given, or a string parsed as an absolute URL. */
function wantedUrl(name: string, expected: string | RegExp, options: { readonly ignoreCase?: unknown } | undefined): string | RegExp {
  const ignoreCase = options?.ignoreCase;
  if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new TestError('INVALID_ARGUMENT', `${name} option ignoreCase must be a boolean`);
  const pattern = toTextPattern(expected);
  // An Electron target has no base URL, and the window's own moves with the wait: a relative string has nothing to resolve against.
  if (pattern.kind !== 'regexp' && !URL.canParse(pattern.value)) {
    throw new TestError('INVALID_ARGUMENT', `${name} takes an absolute URL or a RegExp, not ${JSON.stringify(pattern.value)}: an Electron app has no base URL to resolve it against`);
  }
  // Parsed once, on its own: `https:page` would resolve against a base of the same scheme, and the window's moves.
  return pattern.kind === 'regexp' ? expected : new URL(pattern.value).href;
}
