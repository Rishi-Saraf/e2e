import type { Protocol } from 'devtools-protocol';
import { describe, expect, it } from 'vitest';
import { consoleLevel, consoleText, exceptionError } from '../../src/console-text.ts';

// The arguments below have the shape Chromium sent for each call through the mapper's `goog:cdp.Runtime.consoleAPICalled`, captured from a real run.
// Each expected string is the text a web() target logged for the same call.

type RemoteObject = Protocol.Runtime.RemoteObject;

/** A string argument. */
const text = (value: string): RemoteObject => ({ type: 'string', value });

/** A plain object argument whose preview lists `properties`. */
const object = (properties: Protocol.Runtime.PropertyPreview[], overflow = false): RemoteObject => ({
  type: 'object',
  className: 'Object',
  description: 'Object',
  objectId: '1',
  preview: { type: 'object', description: 'Object', overflow, properties },
});

/** An array argument whose preview lists `items` by index. A missing index is a hole. */
const array = (length: number, items: Readonly<Record<number, string>>): RemoteObject => ({
  type: 'object',
  subtype: 'array',
  className: 'Array',
  description: `Array(${String(length)})`,
  objectId: '1',
  preview: {
    type: 'object',
    subtype: 'array',
    description: `Array(${String(length)})`,
    overflow: false,
    properties: Object.entries(items).map(([name, value]) => ({ name, type: 'number', value })),
  },
});

const error: RemoteObject = {
  type: 'object',
  subtype: 'error',
  className: 'Error',
  description: 'Error: page boom\n    at http://localhost:56251/:13:26',
  objectId: '1',
  preview: {
    type: 'object',
    subtype: 'error',
    description: 'Error: page boom\n    at http://localhost:56251/:13:26',
    overflow: false,
    properties: [
      { name: 'stack', type: 'string', value: 'Error: page boom\n    at http://localhost:56251/:13:26' },
      { name: 'message', type: 'string', value: 'page boom' },
    ],
  },
};

/** An `Error` thrown with `message`, as V8 describes it: its name and message, then its stack. */
const thrown = (message: string): RemoteObject => ({
  type: 'object',
  subtype: 'error',
  className: 'Error',
  description: `Error: ${message}\n    at http://localhost:63939/:1:20\n    at run (http://localhost:63939/:2:3)`,
  objectId: '1',
  preview: { type: 'object', subtype: 'error', description: 'Error', overflow: false, properties: [{ name: 'message', type: 'string', value: message }] },
});

/** A console call with `args`, logged from `url` when one is given, as `goog:cdp.Runtime.consoleAPICalled` sends it. */
const call = (args: RemoteObject[], url?: string): Protocol.Runtime.ConsoleAPICalledEvent => ({
  type: 'log',
  args,
  executionContextId: 2,
  timestamp: 0,
  ...(url === undefined ? {} : { stackTrace: { callFrames: [{ functionName: '', scriptId: '1', url, lineNumber: 12, columnNumber: 25 }] } }),
});

/** An uncaught error's details, as `goog:cdp.Runtime.exceptionThrown` sends them. */
const uncaught = (exception: RemoteObject | undefined, message = 'Uncaught'): Protocol.Runtime.ExceptionDetails => ({
  exceptionId: 1,
  text: message,
  lineNumber: 12,
  columnNumber: 25,
  executionContextId: 2,
  ...(exception === undefined ? {} : { exception }),
});

describe('the text a console call logs on Chromium', () => {
  it('joins the arguments with spaces and leaves % specifiers as written', () => {
    expect(consoleText(call([text('%cstack'), text('color: red'), text('extra')]))).toBe('%cstack color: red extra');
    expect(consoleText(call([text('%s and %s'), text('one')]))).toBe('%s and %s one');
  });

  it('writes strings, numbers, and booleans as String writes them', () => {
    expect(consoleText(call([text('str'), { type: 'number', value: 42, description: '42' }, { type: 'boolean', value: true }]))).toBe('str 42 true');
  });

  it('writes undefined and null', () => {
    expect(consoleText(call([{ type: 'undefined' }, { type: 'object', subtype: 'null', value: null }]))).toBe('undefined null');
  });

  it('writes unserializable numbers as numbers, and a bigint as undefined', () => {
    const values: RemoteObject[] = [
      { type: 'number', unserializableValue: '-0', description: '-0' },
      { type: 'number', unserializableValue: 'NaN', description: 'NaN' },
      { type: 'number', unserializableValue: 'Infinity', description: 'Infinity' },
      { type: 'number', unserializableValue: '-Infinity', description: '-Infinity' },
      { type: 'bigint', unserializableValue: '1n', description: '1n' },
    ];
    expect(consoleText(call(values))).toBe('0 NaN Infinity -Infinity undefined');
  });

  it('writes a plain object from its preview', () => {
    const value = object([
      { name: 's', type: 'string', value: 'str' },
      { name: 'n', type: 'object', subtype: 'null', value: 'null' },
      { name: 'u', type: 'undefined', value: 'undefined' },
    ]);
    expect(consoleText(call([text('state'), value]))).toBe('state {s: str, n: null, u: undefined}');
  });

  it('writes a nested object by its description', () => {
    const value = object([
      { name: 'o', type: 'object', value: 'Object' },
      { name: 'arr', type: 'object', subtype: 'array', value: 'Array(1)' },
    ]);
    expect(consoleText(call([value]))).toBe('{o: Object, arr: Array(1)}');
  });

  it('writes only the properties the preview lists', () => {
    const value = object(
      ['a', 'b', 'c', 'd', 'e'].map((name, index) => ({ name, type: 'number', value: String(index + 1) })),
      true,
    );
    expect(consoleText(call([value]))).toBe('{a: 1, b: 2, c: 3, d: 4, e: 5}');
  });

  it('writes … for a value V8 shortened in a preview, so no part of it is logged', () => {
    // V8 keeps a string's first 50 and last 49 characters around …, and a description's first 99 and ….
    const secret = 'k7Qp2Lx9Vm4Tz8Wc1Rb6Ny3Hd5Fj0Gs'.repeat(6);
    const middle = `${secret.slice(0, 50)}…${secret.slice(-49)}`;
    const end = `Error: ${secret.slice(0, 92)}…`;
    const value = object([
      { name: 's', type: 'string', value: middle },
      { name: 'e', type: 'object', subtype: 'error', value: end },
      { name: 'hundred', type: 'string', value: 'c'.repeat(100) },
    ]);
    const logged = consoleText(call([value, array(2, { 0: middle, 1: '1' })]));
    expect(logged).toBe(`{s: …, e: …, hundred: ${'c'.repeat(100)}} […, 1]`);
    for (let start = 0; start + 8 <= secret.length; start += 1) expect(logged).not.toContain(secret.slice(start, start + 8));
  });

  it('writes a dense array from its preview', () => {
    expect(consoleText(call([array(2, { 0: '1', 1: '2' })]))).toBe('[1, 2]');
    expect(consoleText(call([array(0, {})]))).toBe('[]');
  });

  it('writes the holes of a sparse array as empty', () => {
    expect(consoleText(call([array(6, { 0: '1', 3: '4', 5: '6' })]))).toBe('[1, empty x 2, 4, empty, 6]');
    expect(consoleText(call([array(2, { 1: 'x' })]))).toBe('[empty, x]');
  });

  it('writes an error, a function, a symbol, and other objects by their description', () => {
    const values: RemoteObject[] = [
      error,
      { type: 'function', className: 'Function', description: 'function foo() {}', objectId: '1' },
      { type: 'symbol', description: 'Symbol(s)', objectId: '1' },
      { type: 'object', subtype: 'map', className: 'Map', description: 'Map(1)', objectId: '1' },
      { type: 'object', className: 'Foo', description: 'Foo', objectId: '1', preview: { type: 'object', description: 'Foo', overflow: false, properties: [{ name: 'z', type: 'number', value: '1' }] } },
    ];
    expect(consoleText(call(values))).toBe('Error: page boom\n    at http://localhost:56251/:13:26 function foo() {} Symbol(s) Map(1) Foo');
  });

  it('writes a node as JSHandle@node', () => {
    expect(consoleText(call([{ type: 'object', subtype: 'node', className: 'HTMLDivElement', description: 'div#n.c', objectId: '1' }]))).toBe('JSHandle@node');
  });

  it('leaves where the call was logged from out of its text', () => {
    expect(consoleText(call([text('hi')], 'http://localhost:56251/app.js'))).toBe('hi');
  });

  it('gives each console method the level log.entryAdded gave it', () => {
    const types: Protocol.Runtime.ConsoleAPICalledEvent['type'][] = ['error', 'assert', 'warning', 'debug', 'trace', 'log', 'info', 'table'];
    expect(types.map(consoleLevel)).toEqual(['error', 'error', 'warn', 'debug', 'debug', 'info', 'info', 'info']);
  });
});

describe('the parts of an uncaught error on Chromium', () => {
  it('splits an error into its name and message, and keeps the stack V8 described', () => {
    expect(exceptionError(uncaught(error))).toEqual({ name: 'Error', message: 'page boom', stack: 'Error: page boom\n    at http://localhost:56251/:13:26' });
  });

  it('keeps every line of a message that spans lines, up to the first line that reads like a frame', () => {
    expect(exceptionError(uncaught(thrown('request failed\nretry later')))).toMatchObject({ name: 'Error', message: 'request failed\nretry later' });
    expect(exceptionError(uncaught(thrown('request failed\n  at checkout line 5')))).toMatchObject({ name: 'Error', message: 'request failed\n  at checkout line 5' });
  });

  it('takes the name an error holds as its own property', () => {
    const value = { ...thrown('nope'), description: 'AuthError: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionError(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: 'AuthError' }] } }))).toMatchObject({ name: 'AuthError', message: 'nope' });
  });

  it('gives an error with no message its name and an empty message, as electron() and Firefox do', () => {
    const value: RemoteObject = { type: 'object', subtype: 'error', className: 'Error', description: 'Error\n    at http://localhost:63939/:1:20', objectId: '1' };
    expect(exceptionError(uncaught(value))).toEqual({ name: 'Error', message: '', stack: 'Error\n    at http://localhost:63939/:1:20' });

    const typeError: RemoteObject = { ...value, className: 'TypeError', description: 'TypeError\n    at http://localhost:63939/:1:20' };
    expect(exceptionError(uncaught(typeError))).toMatchObject({ name: 'TypeError', message: '' });
  });

  it('gives an error with no message whose own name is set that name and an empty message', () => {
    const value: RemoteObject = { type: 'object', subtype: 'error', className: 'Error', description: 'AuthFailure\n    at http://localhost:63939/:1:20', objectId: '1', preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: 'AuthFailure' }] } };
    expect(exceptionError(uncaught(value))).toMatchObject({ name: 'AuthFailure', message: '' });
  });

  it('gives a thrown value that is no error as its description, with an empty name and stack, as web() does', () => {
    expect(exceptionError(uncaught(text('str boom')))).toEqual({ name: '', message: 'str boom', stack: '' });
    expect(exceptionError(uncaught(object([{ name: 'a', type: 'number', value: '1' }])))).toEqual({ name: '', message: 'Object', stack: '' });
    expect(exceptionError(uncaught({ type: 'bigint', unserializableValue: '123n', description: '123n' }))).toEqual({ name: '', message: '123n', stack: '' });
  });

  it('keeps a thrown string whole, so a secret with a colon in it stays whole', () => {
    expect(exceptionError(uncaught(text('postgres://admin:pw@db/app')))).toMatchObject({ name: '', message: 'postgres://admin:pw@db/app' });
    expect(exceptionError(uncaught(text('a:b: c\n    at d')))).toMatchObject({ name: '', message: 'a:b: c\n    at d' });
  });

  it('splits an error at the first colon and space, so no character of its name or message is dropped', () => {
    expect(exceptionError(uncaught({ ...thrown('m'), description: 'P:Q: m\n    at http://localhost:63939/:1:20' }))).toMatchObject({ name: 'P:Q', message: 'm' });
    expect(exceptionError(uncaught({ ...thrown('m'), description: 'postgres://admin:pw@db/app\n    at http://localhost:63939/:1:20' }))).toMatchObject({ name: '', message: 'postgres://admin:pw@db/app' });
    expect(exceptionError(uncaught(thrown(':odd')))).toMatchObject({ name: 'Error', message: ':odd' });
  });

  it('names … an error whose own name V8 shortened in the preview, so no part of it is in the name', () => {
    const secret = 'k7Qp2Lx9Vm4Tz8Wc1Rb6Ny3Hd5Fj0Gs'.repeat(4);
    const value = thrown('nope');
    const shortened = `${secret.slice(0, 50)}…${secret.slice(-49)}`;
    const parts = exceptionError(uncaught({ ...value, description: `${secret}: nope\n    at http://localhost:63939/:1:20`, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: shortened }] } }));
    expect(parts).toMatchObject({ name: '…', message: 'nope' });
  });

  it('keeps an own name that is … itself whole', () => {
    const value = { ...thrown('nope'), description: '…: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionError(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: '…' }] } }))).toMatchObject({ name: '…', message: 'nope' });
  });

  it('takes the message from after an own name that holds a colon and a space', () => {
    const value = { ...thrown('nope'), description: 'Auth: token: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionError(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: 'Auth: token' }] } }))).toMatchObject({ name: 'Auth: token', message: 'nope' });
  });

  it('takes the message from after an own name V8 shortened that holds a colon and a space', () => {
    const secret = 'S3cr3t: Name'.repeat(10);
    const value = { ...thrown('nope'), description: `${secret}: nope\n    at http://localhost:63939/:1:20` };
    const shortened = `${secret.slice(0, 50)}…${secret.slice(-49)}`;
    expect(exceptionError(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: shortened }] } }))).toMatchObject({ name: '…', message: 'nope' });
  });

  it('takes the text DevTools gave when it sent no value', () => {
    expect(exceptionError(uncaught(undefined, 'Script error.'))).toEqual({ name: '', message: 'Script error.', stack: '' });
  });

  it('reads the line V8 printed when DevTools sent no value, without the Uncaught it put first', () => {
    expect(exceptionError(uncaught(undefined, 'Uncaught TypeError: x is undefined'))).toEqual({ name: 'TypeError', message: 'x is undefined', stack: '' });
    expect(exceptionError(uncaught(undefined, 'Uncaught (in promise) Error: rejected'))).toEqual({ name: 'Error', message: 'rejected', stack: '' });
    expect(exceptionError(uncaught(undefined, 'Uncaught (in promise) RangeError'))).toEqual({ name: 'RangeError', message: '', stack: '' });
  });

  it('keeps a thrown string whole when DevTools sent no value', () => {
    expect(exceptionError(uncaught(undefined, 'Uncaught postgres://admin:pw@db/app'))).toEqual({ name: '', message: 'postgres://admin:pw@db/app', stack: '' });
  });

  it('leaves out a frame position DevTools did not know when it sent no value', () => {
    const details: Protocol.Runtime.ExceptionDetails = {
      ...uncaught(undefined, 'Uncaught Error: boom'),
      stackTrace: {
        callFrames: [
          { functionName: 'run', scriptId: '1', url: 'http://localhost:63939/app.js', lineNumber: 4, columnNumber: 2 },
          { functionName: '', scriptId: '2', url: 'http://localhost:63939/vendor.js', lineNumber: -1, columnNumber: -1 },
          { functionName: 'init', scriptId: '3', url: 'http://localhost:63939/init.js', lineNumber: 9, columnNumber: -1 },
        ],
      },
    };
    expect(exceptionError(details)).toEqual({
      name: 'Error',
      message: 'boom',
      stack: 'Error: boom\n    at run (http://localhost:63939/app.js:5:3)\n    at <anonymous> (http://localhost:63939/vendor.js)\n    at init (http://localhost:63939/init.js:10)',
    });
  });
});
