/** Electron document reads and URL waits. */

import {
  EngineError,
  pollCondition,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  toTextPattern,
  urlMatches,
  waitDeadline,
  type EngineCall,
} from '@e2e-dev/core/engine';
import type { ElectronSurface } from './surface.ts';
import type { AppWindow } from './windows.ts';

/** One read of a URL wait: whether the condition holds (`undefined` when nothing can be read yet), and what was seen. */
interface Sample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

/**
 * Whether a failed read is one a wait goes on through: the document went
 * away under it (a navigation), or the window is closed or not there yet
 * while the app still runs. A read that hangs is the poll's own to judge.
 */
function isPassingWindowError(surface: ElectronSurface, cause: unknown, screen: string | undefined): boolean {
  if (!(cause instanceof EngineError)) return false;
  return cause.retryable || (cause.code === 'INVALID_STATE' && surface.appRunning && !surface.screenCrashed(screen));
}

/** Report transient window changes as retryable while the app is running. */
export async function readWindow(surface: ElectronSurface, call: EngineCall, read: (window: AppWindow) => string | Promise<string>): Promise<string> {
  try {
    return await read(surface.waitedScreenWindow(call.screenId));
  } catch (cause) {
    if (isPassingWindowError(surface, cause, call.screenId)) {
      throw new EngineError('NODE_STALE', 'the window was loading or closing', { retryable: true, cause });
    }
    throw cause;
  }
}

export async function waitForURL(
  surface: ElectronSurface,
  expected: string | RegExp,
  options: { readonly timeout?: number } | undefined,
  engineCall: EngineCall,
): Promise<void> {
  const name = 'screen.waitForURL';
  rejectUnknownOptions(name, options, ['timeout']);
  const pattern = toTextPattern(expected);
  const wanted = pattern.kind === 'regexp' ? expected : absoluteUrl(pattern.value, name);
  const deadline = waitDeadline(engineCall.timeoutMs);
  let last: Sample | undefined;
  await raceAbort(() => pollCondition({
    deadline,
    signal: engineCall.signal,
    negated: false,
    evaluate: async () => {
      try {
        const url = surface.waitedScreenWindow(engineCall.screenId).page.url();
        last = { matches: urlMatches(url, wanted), observed: `URL ${url}` };
      } catch (cause) {
        if (!isPassingWindowError(surface, cause, engineCall.screenId)) throw cause;
        // What the read before it saw stays what the failure reports: this one saw nothing.
        last = { matches: undefined, observed: last?.observed ?? 'nothing: the window was loading or closing' };
      }
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError('ASSERTION_FAILED', `${name} failed\nexpected: URL ${String(wanted)}\nobserved: ${last?.observed ?? 'nothing'}`, cause === undefined ? undefined : { cause }),
  }), engineCall.signal, name);
}

/** Electron windows have no stable base URL. */
function absoluteUrl(value: string, api: string): string {
  if (!URL.canParse(value)) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes an absolute URL or a RegExp, not ${JSON.stringify(value)}: an Electron app has no base URL to resolve it against`);
  }
  return new URL(value).href;
}
