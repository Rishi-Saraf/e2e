/**
 * A console call or an error nothing in the page caught as the engine
 * reports it to the harness, with where in the page's code a console call
 * was made. Firefox reports one as a `log.entryAdded` event, and Chromium
 * through the DevTools events `worker.ts` follows. The handle adds the tab
 * it came from.
 */

import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';
import type { BidiEventParams } from './protocol/connection.ts';

type LogEvent = BidiEventParams<'log.entryAdded'>;

type StackFrame = NonNullable<LogEvent['stackTrace']>['callFrames'][number];

/** A `console` or `pageError` event without the tab it came from. */
export type AppLogBody =
  | Omit<Extract<EngineEvent, { type: 'console' }>, 'screenId' | 'firstScreen'>
  | Omit<Extract<EngineEvent, { type: 'pageError' }>, 'screenId' | 'firstScreen'>;

/** What a browser may put before an uncaught error's text. */
const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

/** An error's name at the start of its text, `TypeError` of `TypeError: x is undefined`. */
const ERROR_NAME = /^([A-Za-z_$][\w$]*): /;

/** The whole text of an error thrown with no message, such as `TypeError` of `throw new TypeError()`. */
const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;

/** The `console` or `pageError` event of one `log.entryAdded` event, or undefined for one that says nothing of the app. */
export function appLogEvent(entry: LogEvent): AppLogBody | undefined {
  const text = entry.text ?? '';
  const frames = entry.stackTrace?.callFrames ?? [];
  if (entry.type === 'javascript') {
    const head = text.replace(UNCAUGHT, '');
    const name = ERROR_NAME.exec(head)?.[1] ?? (BARE_ERROR_NAME.test(head) ? head : undefined);
    const error = {
      name: name ?? '',
      message: name === undefined ? head : head.slice(name.length + 2),
      stack: frames.length === 0 ? '' : [head, ...frames.map(frameLine)].join('\n'),
    };
    return { type: 'pageError', error };
  }
  return consoleEvent(entry.level, text, frames);
}

/** The `console` event of a call at `level` that logged `text` from the stack `frames`, or undefined for a blank one. */
export function consoleEvent(level: LogEvent['level'], text: string, frames: readonly StackFrame[]): AppLogBody | undefined {
  if (text.trim() === '') return undefined;
  const location = locationOf(frames[0]);
  return { type: 'console', level: levelOf(level), text, ...(location === undefined ? {} : { location }) };
}

/** A BiDi log level as the app log names it. */
function levelOf(level: LogEvent['level']): LogLevel {
  if (level === 'error') return 'error';
  if (level === 'warn') return 'warning';
  if (level === 'debug') return 'debug';
  return 'info';
}

/** A line or column counted from 1, from BiDi's count from 0; undefined for the `-1` of a frame with no position. */
function position(fromZero: number): number | undefined {
  return Number.isSafeInteger(fromZero) && fromZero >= 0 ? fromZero + 1 : undefined;
}

/** Where a frame is, 1-based as `LogLocation` counts. */
function locationOf(frame: StackFrame | undefined): LogLocation | undefined {
  if (frame === undefined || frame.url === '') return undefined;
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  return { url: frame.url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

/** One frame as a V8 stack prints it: `    at load (https://app.test/app.js:12:5)`, without a position the browser did not give. */
function frameLine(frame: StackFrame): string {
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  const at = `${frame.url}${line === undefined ? '' : `:${line}${column === undefined ? '' : `:${column}`}`}`;
  return frame.functionName === '' ? `    at ${at}` : `    at ${frame.functionName} (${at})`;
}
