/** Runner-owned polling assertions on windowed and web-backed screens: `toHaveTitle` and `toHaveURL`. */

import { SampleHistory } from '@e2e-dev/core/lib/expect/samples';
import { asEngineError, TestError, translateEngineError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { describePattern, matchesText, toTextPattern } from '@e2e-dev/core/lib/internal/text';
import { checkStepTimeout, pollReads, type Deadline, type ReadWindow } from '@e2e-dev/core/lib/internal/time';
import type { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { TextMatch } from '@e2e-dev/core/lib/types';
import { createUrlMatcher } from '@e2e-dev/dom/testing';
import type { BrowserScreenExpectation, ScreenshotAssertionOptions, WindowScreenExpectation } from '../types/expect.ts';
import { withMessage } from './heading.ts';
import { expectScreenshot } from './screenshot.ts';

/** One read of a screen assertion poll: whether the positive condition holds (`undefined` while unevaluable), and what was seen. */
interface ScreenSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/** Shared `toHaveScreenshot` and `toHaveTitle` for windowed screens (desktop, Electron, and browsers). */
function windowScreenMatchers(
  context: ScreenContext,
  message: string | undefined,
  negated: boolean,
): Pick<WindowScreenExpectation, 'toHaveScreenshot' | 'toHaveTitle'> {
  const { engine, steps } = context;
  const prefix = `expect.${negated ? 'not.' : ''}`;

  return {
    toHaveScreenshot: (nameOrOptions?: string | ScreenshotAssertionOptions, options?: ScreenshotAssertionOptions) =>
      expectScreenshot(context, undefined, negated, message, nameOrOptions, options),
    async toHaveTitle(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void> {
      const api = `${prefix}toHaveTitle`;
      rejectUnknownOptions(api, options, ['timeout']);
      checkStepTimeout(options?.timeout, api);
      const pattern = toTextPattern(expected, { exact: true });
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollScreen(engine, api, negated, message, `title ${describePattern(pattern)}`, deadline, async (reads, signal) => {
          const title = await reads.read((timeoutMs) => engine.session.windows.title({ ...engine.readOperation(timeoutMs), signal }));
          return { matches: matchesText(title, pattern), observed: `title ${JSON.stringify(title)}` };
        });
      }, { verifies: true });
    },
  };
}

/** Window screen assertions (`toHaveScreenshot` and `toHaveTitle`); each matcher runs as one assertion step on one deadline. */
export function createWindowScreenExpectation(
  context: ScreenContext,
  message: string | undefined,
  negated = false,
): WindowScreenExpectation {
  return {
    get not() {
      return createWindowScreenExpectation(context, message, !negated);
    },
    ...windowScreenMatchers(context, message, negated),
  };
}

/** Browser screen assertions (`toHaveScreenshot`, `toHaveTitle`, and `toHaveURL`); each matcher runs as one assertion step on one deadline. */
export function createBrowserScreenExpectation(
  context: ScreenContext,
  message: string | undefined,
  negated = false,
): BrowserScreenExpectation {
  const { engine, steps } = context;
  const prefix = `expect.${negated ? 'not.' : ''}`;

  return {
    get not() {
      return createBrowserScreenExpectation(context, message, !negated);
    },
    ...windowScreenMatchers(context, message, negated),
    async toHaveURL(expected: string | RegExp, options?: { readonly ignoreCase?: boolean; readonly timeout?: number }): Promise<void> {
      const api = `${prefix}toHaveURL`;
      rejectUnknownOptions(api, options, ['ignoreCase', 'timeout']);
      checkStepTimeout(options?.timeout, api);
      const matcher = createUrlMatcher(api, expected, {
        appBase: context.appBase,
        navigable: context.engine.session.verbs.has('navigate'),
        ignoreCase: options?.ignoreCase,
      });
      await steps.run('assertion', api, String(expected), async () => {
        const deadline = engine.deadline(options?.timeout ?? engine.assertionTimeout);
        await pollScreen(engine, api, negated, message, matcher.expected, deadline, async (reads, signal) => {
          const url = await reads.read((timeoutMs) => engine.session.windows.url({ ...engine.readOperation(timeoutMs), signal }));
          return matcher.evaluate(url);
        });
      }, { verifies: true });
    },
  };
}

/**
 * Polls one screen read on a single assertion deadline, forwarding background
 * engine errors through `session.verify` and retrying retryable engine errors
 * (such as reads racing a navigation or transient window close).
 */
async function pollScreen(
  engine: LocatorEngine,
  api: string,
  negated: boolean,
  message: string | undefined,
  expectedLabel: string,
  deadline: Deadline,
  read: (reads: ReadWindow, signal: AbortSignal) => Promise<ScreenSample>,
): Promise<void> {
  const samples = new SampleHistory('expect', (text) => engine.redact(text));
  try {
    await samples.record(engine, () =>
      engine.session.verify(engine.operationWithin(deadline), async (watched) => {
        let last: ScreenSample | undefined;
        await pollReads({
          deadline,
          reads: engine.reads(deadline),
          signal: watched.signal,
          negated,
          evaluate: async (reads) => {
            try {
              last = await read(reads, watched.signal);
            } catch (cause) {
              const engineError = asEngineError(cause);
              if (engineError?.retryable === true) {
                last = { matches: undefined, observed: last?.observed ?? `nothing: ${engineError.message}` };
                samples.add(last.observed);
                return undefined;
              }
              throw cause;
            }
            samples.add(last.observed);
            return last.matches;
          },
          onTimeout: (cause) =>
            new TestError(
              'ASSERTION_FAILED',
              [
                withMessage(message, `${api} failed`),
                `expected: ${negated ? 'not ' : ''}${expectedLabel}`,
                `observed: ${last?.observed ?? 'nothing'}`,
              ].join('\n'),
              cause === undefined ? undefined : { cause },
            ),
        });
      }),
    );
  } catch (cause) {
    throw asEngineError(cause) === undefined ? cause : translateEngineError(cause, ` in ${api}`);
  }
}
