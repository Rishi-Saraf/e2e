import { describe, expect, it } from 'vitest';
import type { Protocol } from 'devtools-protocol';
import { exceptionEvent, locationOf } from '../../src/console-text.ts';

/** One frame of a stack, its line and column counted from 0 as the protocol counts them. */
function frame(lineNumber: number, columnNumber: number, functionName = 'load'): Protocol.Runtime.CallFrame {
  return { functionName, scriptId: '1', url: 'file:///app/index.js', lineNumber, columnNumber };
}

/** An exception's details as `Runtime.exceptionThrown` reports them. */
function thrown(details: Partial<Protocol.Runtime.ExceptionDetails>): Protocol.Runtime.ExceptionDetails {
  return { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, ...details };
}

describe('locationOf', () => {
  it('counts the top frame\'s line and column from 1', () => {
    expect(locationOf({ callFrames: [frame(11, 4), frame(0, 0)] })).toEqual({ url: 'file:///app/index.js', line: 12, column: 5 });
  });

  it('leaves out a line or column of -1, and a frame with no URL', () => {
    expect(locationOf({ callFrames: [frame(-1, -1)] })).toEqual({ url: 'file:///app/index.js' });
    expect(locationOf({ callFrames: [frame(3, -1)] })).toEqual({ url: 'file:///app/index.js', line: 4 });
    expect(locationOf({ callFrames: [{ ...frame(3, 2), url: '' }] })).toBeUndefined();
    expect(locationOf(undefined)).toBeUndefined();
  });
});

describe('exceptionEvent', () => {
  it('reads an error\'s name, message, and stack from its description, with no location', () => {
    const entry = exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'TypeError', description: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
      stackTrace: { callFrames: [frame(2, 0)] },
      url: 'file:///app/index.js',
      lineNumber: 2,
    }));
    expect(entry).toEqual({
      type: 'pageError',
      error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
    });
  });

  it('names an error thrown with no message', () => {
    const described = (className: string, description: string) => exceptionEvent(thrown({ exception: { type: 'object', subtype: 'error', className, description } })).error;
    expect(described('TypeError', 'TypeError\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
    expect(described('Refused', 'Refused\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Refused', message: '', stack: 'Refused\n    at load (file:///app/index.js:3:1)' });
    expect(exceptionEvent(thrown({ text: 'Uncaught TypeError', stackTrace: { callFrames: [frame(2, 0)] } })).error)
      .toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
  });

  it('names an error whose own name is no identifier by that whole name', () => {
    const described = (name: string, description: string) => exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'Error', description, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: name }] } },
    })).error;
    expect(described('HTTP Error', 'HTTP Error: blocked: by policy\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'HTTP Error', message: 'blocked: by policy', stack: 'HTTP Error: blocked: by policy\n    at load (file:///app/index.js:3:1)' });
    expect(described('Not-Found', 'Not-Found\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Not-Found', message: '', stack: 'Not-Found\n    at load (file:///app/index.js:3:1)' });
    expect(described('', 'Error: a: b\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Error', message: 'a: b', stack: 'Error: a: b\n    at load (file:///app/index.js:3:1)' });
  });

  it('keeps a line of an error\'s message that reads like a frame in the message', () => {
    const described = (message: string, description: string) => exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'Error', description, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'message', type: 'string', value: message }] } },
    })).error;
    expect(described('private-prefix\n    at private-suffix', 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)')).toEqual({
      name: 'Error',
      message: 'private-prefix\n    at private-suffix',
      stack: 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)',
    });
    const long = `${'a'.repeat(60)}\n    at ${'b'.repeat(60)}`;
    expect(described(`${long.slice(0, 50)}…${long.slice(-49)}`, `Error: ${long}\n    at load (file:///app/index.js:3:1)`)).toEqual({
      name: 'Error',
      message: long,
      stack: `Error: ${long}\n    at load (file:///app/index.js:3:1)`,
    });
    expect(exceptionEvent(thrown({ text: 'Uncaught Error: private-prefix\n    at private-suffix', stackTrace: { callFrames: [frame(2, 0)] } })).error).toEqual({
      name: 'Error',
      message: 'private-prefix\n    at private-suffix',
      stack: 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)',
    });
  });

  it('keeps a thrown value that is no error as the message', () => {
    expect(exceptionEvent(thrown({ text: 'Uncaught (in promise)', exception: { type: 'string', value: 'TypeError' } })).error).toEqual({ name: '', message: 'TypeError', stack: '' });
    expect(exceptionEvent(thrown({ text: 'Uncaught', exception: { type: 'number', value: 7, description: '7' } })).error).toEqual({ name: '', message: '7', stack: '' });
  });

  it('prints a frame with no position without one', () => {
    const entry = exceptionEvent(thrown({ text: 'Uncaught Error: boom', stackTrace: { callFrames: [frame(-1, -1), frame(4, -1, '')] } }));
    expect(entry.error?.stack).toBe('Error: boom\n    at load (file:///app/index.js)\n    at file:///app/index.js:5');
  });
});
