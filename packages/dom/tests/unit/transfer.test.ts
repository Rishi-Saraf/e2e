import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { decodeJsonTransfer, encodeJsonTransfer, type JsonTransfer } from '../../src/transfer.ts';

const VALUE = {
  nodes: [{ role: 'button', name: 'Zażółć gęślą jaźń 🙂 日本語 "quoted" \\ back\nslash' }],
  ids: ['n1'],
  truncated: false,
  href: 'https://example.com/?q=ä',
};

/** Base64 of the UTF-8 JSON, as a browser's `encodeJsonTransfer` answers it. */
function browserEncoded(value: object): string {
  return `b:${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}`;
}

/**
 * Runs the encoder's source in a fresh realm, as an engine sends it to a
 * page, after `patch` runs there as the page's own script. A Node realm has
 * no native `TextEncoder` (Node's is JavaScript), so the base64 path runs
 * only in a browser: `packages/web`'s integration tests cover it.
 */
function encodeInRealm(value: object, base64: boolean, patch = ''): JsonTransfer<object> {
  const realm = vm.createContext({});
  vm.runInContext(patch, realm);
  const encode = vm.runInContext(`(${encodeJsonTransfer.toString()})`, realm) as typeof encodeJsonTransfer;
  return encode(value, base64);
}

describe('decodeJsonTransfer', () => {
  it.each([
    ['ASCII', { name: 'Sign in', count: 3 }],
    ['Polish', { name: 'Zażółć gęślą jaźń' }],
    ['emoji', { name: '🙂👍🏽 flags 🇵🇱' }],
    ['CJK', { name: '日本語のテキスト 中文 한국어' }],
    ['escapes', { name: 'a "quoted" \\ back\nslash\t\u0000' }],
    ['a lone surrogate', { name: '\ud800 alone' }],
  ])('decodes base64 of %s JSON', (_label, value) => {
    expect(decodeJsonTransfer(browserEncoded(value))).toEqual(value);
  });

  it('parses JSON text', () => {
    expect(decodeJsonTransfer(JSON.stringify(VALUE))).toEqual(VALUE);
  });

  it('hands back a structured answer as it is', () => {
    expect(decodeJsonTransfer(VALUE)).toBe(VALUE);
  });

  it('fails on JSON text that does not parse', () => {
    expect(() => decodeJsonTransfer('{"nodes":')).toThrow(SyntaxError);
  });
});

describe('encodeJsonTransfer', () => {
  it.each([true, false])('answers JSON text with no native base64 encoder, base64 %s', (base64) => {
    const sent = encodeInRealm(VALUE, base64);
    expect(sent).toBe(JSON.stringify(VALUE));
    expect(decodeJsonTransfer(sent)).toEqual(VALUE);
  });

  it.each([
    ['JSON.stringify is replaced', 'JSON.stringify = () => "{}";'],
    ['JSON.stringify is a bound function', 'JSON.stringify = (() => "{}").bind(null);'],
    ['Object.prototype has toJSON', 'Object.defineProperty(Object.prototype, "toJSON", { value: () => "x", configurable: true });'],
    ['Array.prototype has toJSON', 'Object.defineProperty(Array.prototype, "toJSON", { value: () => "x", configurable: true });'],
    ['Function.prototype.toString throws', 'Function.prototype.toString = () => { throw new Error("no"); };'],
  ])('answers the value as it is when %s', (_label, patch) => {
    expect(encodeInRealm(VALUE, true, patch)).toBe(VALUE);
  });
});
