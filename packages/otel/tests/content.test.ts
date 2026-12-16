import { hash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redactedContent, stringify, viewDigest } from '../src/ai-trace-content.ts';

describe('stringify', () => {
  it('replaces binary payloads with a size note', () => {
    const text = stringify({ data: new Uint8Array(3), nested: [new ArrayBuffer(8)], n: 1n });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 8 bytes omitted]'],
      n: '1',
    });
  });

  it('replaces a Node Buffer with the same note, though its toJSON runs before the replacer', () => {
    const text = stringify({ data: Buffer.from('abc'), nested: [Buffer.alloc(5)], view: new DataView(new ArrayBuffer(4)) });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 5 bytes omitted]'],
      view: '[binary 4 bytes omitted]',
    });
    expect(stringify(Buffer.from('abc'))).toBe('"[binary 3 bytes omitted]"');
  });

  it('replaces binary that another object\'s toJSON returns', () => {
    const text = stringify({
      view: { toJSON: () => new Uint8Array([65, 66]) },
      buffer: { toJSON: () => Buffer.from('sk-1') },
    });
    expect(JSON.parse(text)).toEqual({ view: '[binary 2 bytes omitted]', buffer: '[binary 4 bytes omitted]' });
  });
});

it('leaves plain text and JSON of other attributes as they are, but for redaction', () => {
  const redact = (text: string): string => text.replaceAll('hunter2', '<secret>');
  expect(redactedContent('gen_ai.request.model', 'gpt hunter2', redact)).toBeUndefined();
  expect(redactedContent('gen_ai.tool.call.result', '{"type":"blob","content":"aGVsbG8=","pw":"hunter2"}', redact))
    .toBe('{"type":"blob","content":"aGVsbG8=","pw":"<secret>"}');
  for (const text of ['{broken', '['.repeat(6000) + '0' + ']'.repeat(6000)]) {
    expect(redactedContent('gen_ai.input.messages', text, redact)).toBe('"[content omitted]"');
    expect(redactedContent('exception.message', text, redact)).toBeUndefined();
  }
  expect(redactedContent('ai.response.usage', '{"hu\\u006eter2":42}', redact)).toBe('{"<secret>":42}');
  expect(redactedContent('toString', '{broken', redact)).toBeUndefined();
  expect(redactedContent('ai.decision.state', JSON.stringify([
    { type: 'file', data: 'aGVsbG8=', mediaType: 'image/png' },
    { type: 'text', text: 'notes hunter2' },
  ]), redact)).toBe(JSON.stringify([
    { type: 'file', data: '[binary 5 bytes omitted]', mediaType: 'image/png' },
    { type: 'text', text: 'notes <secret>' },
  ]));
});

it('keeps an object that only looks like a serialized Buffer', () => {
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: ['a'] } }))).toEqual({ v: { type: 'Buffer', data: ['a'] } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: [1], extra: true } }))).toEqual({ v: { type: 'Buffer', data: [1], extra: true } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: Object.assign([65], { length: 3 }) } }))).toEqual({ v: { type: 'Buffer', data: [65, null, null] } });
  class Upload {
    constructor(readonly filename: string, readonly data: number[]) {}
    get type(): string { return 'Buffer'; }
  }
  expect(JSON.parse(stringify({ v: new Upload('report.csv', [97, 98, 99]) }))).toEqual({ v: { filename: 'report.csv', data: [97, 98, 99] } });
  class Shaped {
    readonly type = 'Buffer';
    readonly data = [1, 2];
  }
  expect(JSON.parse(stringify({ v: new Shaped() }))).toEqual({ v: { type: 'Buffer', data: [1, 2] } });
  const hidden = Object.defineProperty({ note: 'keep me', data: [1, 2] }, 'type', { value: 'Buffer', enumerable: false });
  expect(JSON.parse(stringify({ v: hidden }))).toEqual({ v: { note: 'keep me', data: [1, 2] } });
});

it('reads each value once, as JSON.stringify does without a replacer', () => {
  let reads = 0;
  const list: number[] = [];
  Object.defineProperty(list, 0, { enumerable: true, get: () => { reads += 1; if (reads > 1) throw new Error('read twice'); return 1; } });
  list.length = 1;
  expect(stringify(list)).toBe('[1]');
  let dataReads = 0;
  const record = { type: 'text', get data() { dataReads += 1; if (dataReads > 1) throw new Error('read twice'); return 'x'; } };
  expect(JSON.parse(stringify({ record }))).toEqual({ record: { type: 'text', data: 'x' } });
  let byteReads = 0;
  const bytes: number[] = [];
  Object.defineProperty(bytes, 0, { enumerable: true, get: () => { byteReads += 1; if (byteReads > 1) throw new Error('read twice'); return 65; } });
  expect(JSON.parse(stringify({ type: 'Buffer', data: bytes }))).toEqual({ type: 'Buffer', data: [65] });
});

describe('viewDigest', () => {
  const asJson = (values: ArrayLike<unknown>) => hash('sha256', JSON.stringify(Array.from(values)));

  it('hashes a typed array and its parsed JSON copy alike, as their JSON array text', () => {
    const floats = new Float32Array([0.1, -0, Number.NaN, Number.NEGATIVE_INFINITY, 1e-7, 3.4e38]);
    const copy: Record<number, unknown> = { ...JSON.parse(JSON.stringify(Array.from(floats))) };
    expect(viewDigest(floats, floats.length)).toBe(asJson(floats));
    expect(viewDigest(copy, floats.length)).toBe(asJson(floats));
    expect(viewDigest(new Uint8Array(0), 0)).toBe(asJson([]));
  });

  it('streams across chunk boundaries without changing the digest', () => {
    const bytes = new Uint8Array(200_003).map((_, i) => i % 256);
    expect(viewDigest(bytes, bytes.length)).toBe(asJson(bytes));
    expect(viewDigest(bytes, bytes.length)).not.toBe(viewDigest(bytes.subarray(1), bytes.length - 1));
  });
});
