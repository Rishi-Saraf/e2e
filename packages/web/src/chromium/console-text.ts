/**
 * Formatting CDP `Runtime.consoleAPICalled` and `Runtime.exceptionThrown`
 * events into `EngineEvent` log/error payloads.
 */

import type { Protocol } from 'devtools-protocol';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';

/** Formats a console call's remote object arguments as one line. */
export function consoleText(args: readonly Protocol.Runtime.RemoteObject[]): string {
  return args.map(argumentText).join(' ');
}

function argumentText(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'string') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.type !== 'object' && arg.type !== 'function') return String(arg.value);
  if (arg.subtype === 'null') return 'null';
  if (arg.subtype === 'error' || arg.preview === undefined) return arg.description ?? arg.type;
  return previewText(arg.preview);
}

function previewText(preview: Protocol.Runtime.ObjectPreview): string {
  const more = preview.overflow ? ', …' : '';
  if (preview.subtype === 'array') return `[${preview.properties.map(propertyText).join(', ')}${more}]`;
  return `{${preview.properties.map((property) => `${property.name}: ${propertyText(property)}`).join(', ')}${more}}`;
}

function propertyText({ value, type }: Protocol.Runtime.PropertyPreview): string {
  if (value === undefined) return type;
  return value.length === 100 && (value[50] === '…' || value[99] === '…') ? '…' : value;
}

/** Maps a CDP console call type to `LogLevel`. */
export function levelOf(type: string): LogLevel {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning') return 'warning';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'info';
}

function position(fromZero: number): number | undefined {
  return Number.isSafeInteger(fromZero) && fromZero >= 0 ? fromZero + 1 : undefined;
}

/** Extracts 1-based source location from a CDP stack trace. */
export function locationOf(stackTrace: Protocol.Runtime.StackTrace | undefined): LogLocation | undefined {
  const frame = stackTrace?.callFrames[0];
  if (frame === undefined || frame.url === '') return undefined;
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  return { url: frame.url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

const ERROR_NAME = /^([A-Za-z_$][\w$]*): /;
const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;
const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

/** Formats an uncaught CDP exception into a `pageError` engine event. */
export function exceptionEvent(details: Protocol.Runtime.ExceptionDetails): Extract<EngineEvent, { type: 'pageError' }> {
  const { exception } = details;
  const printed = details.text.replace(UNCAUGHT, '');
  const described =
    exception === undefined
      ? [printed, ...(details.stackTrace?.callFrames ?? []).map(frameLine)].join('\n')
      : (exception.description ?? String(exception.value));
  const error = exception === undefined || exception.subtype === 'error';
  const lines = described.split('\n');
  const msg = exception?.preview?.properties.find((property) => property.name === 'message' && property.type === 'string')?.value;
  const end = exception === undefined ? printed : msg?.length === 100 && msg[50] === '…' ? msg.slice(51) : (msg ?? '');
  const frames = error ? lines.findIndex((line, index) => line.startsWith('    at ') && lines.slice(0, index).join('\n').endsWith(end)) : -1;
  const head = frames === -1 ? described : lines.slice(0, frames).join('\n');
  const bare = error && (head === exception?.className || BARE_ERROR_NAME.test(head));
  const own = exception?.preview?.properties.find((property) => property.name === 'name')?.value;
  const ownName = own !== undefined && own !== '' && (head === own || head.startsWith(`${own}: `)) ? own : undefined;
  const name = error ? (ownName ?? ERROR_NAME.exec(head)?.[1] ?? (bare ? head : undefined)) : undefined;
  return {
    type: 'pageError',
    error: {
      name: name ?? '',
      message: name === undefined ? head : head.slice(name.length + 2),
      stack: frames === -1 ? '' : described,
    },
  };
}

function frameLine(frame: Protocol.Runtime.CallFrame): string {
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  const at = `${frame.url}${line === undefined ? '' : `:${line}${column === undefined ? '' : `:${column}`}`}`;
  return frame.functionName === '' ? `    at ${at}` : `    at ${frame.functionName} (${at})`;
}
