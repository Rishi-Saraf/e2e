/**
 * The text of a console call and of an uncaught error on Chromium, built
 * from the DevTools objects the chromium-bidi mapper forwards as
 * `goog:cdp.Runtime.consoleAPICalled` and `goog:cdp.Runtime.exceptionThrown`.
 * The engine reads those instead of `log.entryAdded`, whose formatter in the
 * mapper throws on valid calls (`console.log('%cstack', 'color: red',
 * 'extra')`) and takes the mapper down with it (`worker.ts`).
 *
 * A console call's text is its arguments' previews joined by spaces, as
 * Playwright's `ConsoleMessage.text()` writes it on Chromium, so a `bidi()`
 * target logs what a `web()` target does. `%` specifiers stay as written.
 */

import type { Protocol } from 'devtools-protocol';

type RemoteObject = Protocol.Runtime.RemoteObject;

/** The number an unserializable value stands for, as Playwright's `parseUnserializableValue` reads it. */
function unserializable(value: string): number | undefined {
  if (value === 'NaN') return Number.NaN;
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === '-0') return -0;
  return undefined;
}

/**
 * A preview's value, or `…` where V8 shortened it: past 100 characters its
 * inspector (`abbreviateString` in `src/inspector/value-mirror.cc`) keeps a
 * string's first 50 and last 49 around `…`, and a description's first 99
 * and `…`. A secret is redacted only where its whole value appears, so a
 * part of one never reaches the text. A value V8 left whole that has that
 * exact shape is written as `…` too.
 */
function whole(value: string | undefined): string {
  const text = String(value);
  return text.length === 100 && (text[50] === '…' || text[99] === '…') ? '…' : text;
}

/** An array's items from its preview, with `empty` for each run of holes, as Playwright's `sparseArrayToString` writes them. */
function sparseArrayToString(properties: readonly Protocol.Runtime.PropertyPreview[]): string {
  const items = properties.map(({ name, value }) => ({ index: Number(name), value })).filter(({ index }) => !Number.isNaN(index) && index >= 0);
  items.sort((a, b) => a.index - b.index);
  let last = -1;
  const tokens: string[] = [];
  for (const { index, value } of items) {
    const empty = index - last - 1;
    if (empty === 1) tokens.push('empty');
    else if (empty > 1) tokens.push(`empty x ${String(empty)}`);
    tokens.push(whole(value));
    last = index;
  }

  return `[${tokens.join(', ')}]`;
}

/**
 * One argument as Playwright's `JSHandle` previews it on Chromium: a value
 * with no object id as `String` writes it, a plain object or an array from
 * its preview, with `…` for a value V8 shortened there, a node as
 * `JSHandle@node`, and any other object by its description.
 */
function preview(value: RemoteObject): string {
  if (value.objectId === undefined) {
    const primitive: unknown = value.unserializableValue === undefined ? value.value : unserializable(value.unserializableValue);
    return String(primitive);
  }

  if (value.subtype === 'node') return 'JSHandle@node';
  if (value.description === 'Object' && value.preview !== undefined) return `{${value.preview.properties.map(({ name, value: shown }) => `${name}: ${whole(shown)}`).join(', ')}}`;
  if (value.subtype === 'array' && value.preview !== undefined) return sparseArrayToString(value.preview.properties);
  return value.description ?? `JSHandle@${value.subtype ?? value.type}`;
}

/** The text a console call logs, as `web()` writes it. Where it was logged from is the event's `location`. */
export function consoleText({ args }: Protocol.Runtime.ConsoleAPICalledEvent): string {
  return args.map(preview).join(' ');
}

/** The whole first line of an error thrown with no message, such as `TypeError` of `throw new TypeError()`. */
const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;

/** What V8 puts before an exception's message in the text of one it reports with no exception object. */
const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

/** A frame's `:line:column`, 1-based, or as much of it as DevTools knew: it sends -1 for a position it has not. */
function place(lineNumber: number, columnNumber: number): string {
  if (lineNumber < 0) {
    return '';
  }

  return columnNumber < 0 ? `:${String(lineNumber + 1)}` : `:${String(lineNumber + 1)}:${String(columnNumber + 1)}`;
}

/** The level `log.entryAdded` gives a console call of this type. */
export function consoleLevel(type: Protocol.Runtime.ConsoleAPICalledEvent['type']): 'error' | 'warn' | 'debug' | 'info' {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning') return 'warn';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'info';
}

/**
 * The name, message, and stack of an uncaught error, as `web()` reports
 * them, split from V8's description of the value as Playwright's
 * `exceptionToError` splits it on Chromium. Playwright splits at the first
 * `:` and skips the character after it, so it cuts a thrown
 * `'postgres://admin:pw@db/app'` and a configured secret in it no longer
 * matches whole. Here an error is split at the first `: `, which
 * drops nothing, and any other thrown value, such as a string or an object,
 * is written whole with an empty name. An error's own `name` is written
 * whole or as `…`, as a preview value is, and its message starts after that
 * name and `: ` in the description, since the name can hold a `: ` too.
 * Where V8 shortened the name, its end is found by the 49 characters the
 * preview kept of it. An error with no message is described by its name
 * alone, which is its name with an empty message, as `electron()` and
 * Firefox report it. With no exception object, DevTools sends only the line
 * V8 printed, such as `Uncaught (in promise) TypeError: x`, and the frames:
 * those are read into the same shape without the `Uncaught` V8 put first.
 */
export function exceptionError(details: Protocol.Runtime.ExceptionDetails): { readonly name: string; readonly message: string; readonly stack: string } {
  const { exception, stackTrace } = details;
  if (exception !== undefined && exception.subtype !== 'error') return { name: '', message: exception.description || String(exception.value), stack: '' };

  const frames = (stackTrace?.callFrames ?? []).map(({ functionName, url, lineNumber, columnNumber }) => `\n    at ${functionName || '<anonymous>'} (${url}${place(lineNumber, columnNumber)})`);
  const described = exception === undefined ? `${details.text.replace(UNCAUGHT, '')}${frames.join('')}` : exception.description || String(exception.value);

  const lines = described.split('\n');
  const first = lines.findIndex((line) => line.startsWith('    at'));
  const withName = first === -1 ? described : lines.slice(0, first).join('\n');
  const stack = first === -1 ? '' : described;

  const separator = withName.indexOf(': ');
  const ownName = exception?.preview?.properties.find(({ name }) => name === 'name');
  const shown = ownName?.value ?? 'Error';
  if (separator === -1 && (withName === shown || withName === exception?.className || BARE_ERROR_NAME.test(withName))) {
    return { name: ownName === undefined ? withName : whole(shown), message: '', stack };
  }

  const name = ownName === undefined ? (separator === -1 ? '' : withName.slice(0, separator)) : whole(shown);
  const [after, from] = ownName === undefined ? [': ', 0] : name !== shown ? [`${shown.slice(-49)}: `, 50] : [`${shown}: `, 0];
  const at = withName.indexOf(after, from);
  const message = at === -1 ? withName : withName.slice(at + after.length);
  return { name, message, stack };
}
