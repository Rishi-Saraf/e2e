import type { Protocol } from 'devtools-protocol';
import { describe, expect, it } from 'vitest';
import { consoleLevel, consoleText, exceptionText } from '../../src/console-text.ts';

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

  it('adds where the call was logged from when its stack names a url', () => {
    expect(consoleText(call([text('hi')], 'http://localhost:56251/app.js'))).toBe('hi (at http://localhost:56251/app.js:13)');
    expect(consoleText(call([text('hi')], ''))).toBe('hi');
  });

  it('gives each console method the level log.entryAdded gave it', () => {
    const types: Protocol.Runtime.ConsoleAPICalledEvent['type'][] = ['error', 'assert', 'warning', 'debug', 'trace', 'log', 'info', 'table'];
    expect(types.map(consoleLevel)).toEqual(['error', 'error', 'warn', 'debug', 'debug', 'info', 'info', 'info']);
  });
});

describe('the text of an uncaught error on Chromium', () => {
  it('writes an error as its name, its message, and its top frame', () => {
    expect(exceptionText(uncaught(error))).toBe('Error: page boom at http://localhost:56251/:13:26');
  });

  it('keeps every line of a message that spans lines, and takes the first line that reads like a frame as the top one', () => {
    expect(exceptionText(uncaught(thrown('request failed\nretry later')))).toBe('Error: request failed\nretry later at http://localhost:63939/:1:20');
    expect(exceptionText(uncaught(thrown('request failed\n  at checkout line 5')))).toBe('Error: request failed\n  at checkout line 5 at checkout line 5');
  });

  it('writes the name an error holds as its own property', () => {
    const value = { ...thrown('nope'), description: 'AuthError: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionText(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: 'AuthError' }] } }))).toBe('AuthError: nope at http://localhost:63939/:1:20');
  });

  it('writes an error with no message with an empty name, as web() does', () => {
    const value: RemoteObject = { type: 'object', subtype: 'error', className: 'Error', description: 'Error\n    at http://localhost:63939/:1:20', objectId: '1' };
    expect(exceptionText(uncaught(value))).toBe(': Error at http://localhost:63939/:1:20');
  });

  it('writes a thrown value that is no error by its description with an empty name, as web() does', () => {
    expect(exceptionText(uncaught(text('str boom')))).toBe(': str boom');
    expect(exceptionText(uncaught(object([{ name: 'a', type: 'number', value: '1' }])))).toBe(': Object');
    expect(exceptionText(uncaught({ type: 'bigint', unserializableValue: '123n', description: '123n' }))).toBe(': 123n');
  });

  it('writes a thrown string whole, so a secret with a colon in it stays whole', () => {
    expect(exceptionText(uncaught(text('postgres://admin:pw@db/app')))).toBe(': postgres://admin:pw@db/app');
    expect(exceptionText(uncaught(text('a:b: c\n    at d')))).toBe(': a:b: c\n    at d');
  });

  it('splits an error at the first colon and space, so no character of its name or message is dropped', () => {
    expect(exceptionText(uncaught({ ...thrown('m'), description: 'P:Q: m\n    at http://localhost:63939/:1:20' }))).toBe('P:Q: m at http://localhost:63939/:1:20');
    expect(exceptionText(uncaught({ ...thrown('m'), description: 'postgres://admin:pw@db/app\n    at http://localhost:63939/:1:20' }))).toBe(': postgres://admin:pw@db/app at http://localhost:63939/:1:20');
    expect(exceptionText(uncaught(thrown(':odd')))).toBe('Error: :odd at http://localhost:63939/:1:20');
  });

  it('writes … for an own name V8 shortened in the preview, so no part of it is logged', () => {
    const secret = 'k7Qp2Lx9Vm4Tz8Wc1Rb6Ny3Hd5Fj0Gs'.repeat(4);
    const value = thrown('nope');
    const shortened = `${secret.slice(0, 50)}…${secret.slice(-49)}`;
    const logged = exceptionText(uncaught({ ...value, description: `${secret}: nope\n    at http://localhost:63939/:1:20`, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: shortened }] } }));
    expect(logged).toBe(`…: nope at http://localhost:63939/:1:20`);
  });

  it('writes an own name that is … itself whole', () => {
    const value = { ...thrown('nope'), description: '…: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionText(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: '…' }] } }))).toBe('…: nope at http://localhost:63939/:1:20');
  });

  it('takes the message from after an own name that holds a colon and a space', () => {
    const value = { ...thrown('nope'), description: 'Auth: token: nope\n    at http://localhost:63939/:1:20' };
    expect(exceptionText(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: 'Auth: token' }] } }))).toBe('Auth: token: nope at http://localhost:63939/:1:20');
  });

  it('takes the message from after an own name V8 shortened that holds a colon and a space', () => {
    const secret = 'S3cr3t: Name'.repeat(10);
    const value = { ...thrown('nope'), description: `${secret}: nope\n    at http://localhost:63939/:1:20` };
    const shortened = `${secret.slice(0, 50)}…${secret.slice(-49)}`;
    expect(exceptionText(uncaught({ ...value, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: shortened }] } }))).toBe('…: nope at http://localhost:63939/:1:20');
  });

  it('writes the text and frames DevTools gave when it sent no value', () => {
    expect(exceptionText(uncaught(undefined, 'Script error.'))).toBe(': Script error.');
  });
});
