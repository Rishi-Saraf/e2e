/**
 * How a read's JSON data crosses a JSON protocol (DevTools, WebDriver BiDi).
 * Chromium passes a string answer with any non-ASCII character in it about
 * twice as slow as one in pure ASCII, so the page sends such JSON as base64
 * of its UTF-8 bytes, which is ASCII, and the engine decodes them; WebKit
 * gains a little too. Pure-ASCII JSON, which base64 only grows by a third,
 * and every answer on Firefox, where base64 is slower, stay JSON text.
 */

/** What `encodeJsonTransfer` answers: `b:` and base64 of the UTF-8 JSON, the JSON text itself, or the value as it is. */
export type JsonTransfer<T extends object> = T | string;

/** Whether `browser` takes JSON with non-ASCII text faster as base64 (`encodeJsonTransfer`'s `base64`). */
export function prefersBase64Transfer(browser: 'chromium' | 'firefox' | 'webkit'): boolean {
  return browser !== 'firefox';
}

/**
 * Encodes `value` in the page for one protocol answer. A page that replaced
 * the serializer or put a `toJSON` on the prototypes every value inherits
 * gets the value back as it is, for the protocol's own structured copy.
 * With `base64`, JSON with a non-ASCII character goes as base64 when the
 * page's encoders are native; otherwise, and for pure-ASCII JSON, the JSON
 * text. Self-contained, sent as source text: JSON text starts with `{`,
 * `[`, `"`, a digit, or a literal, never with `b:`.
 */
export function encodeJsonTransfer<T extends object>(value: T, base64: boolean): JsonTransfer<T> {
  let json: string;
  try {
    if (
      typeof JSON.stringify !== 'function' ||
      !/^function stringify\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(JSON.stringify)) ||
      'toJSON' in Object.prototype ||
      'toJSON' in Array.prototype
    ) return value;
    json = JSON.stringify(value);
  } catch {
    // A page can also replace the intrinsics that tell its serializer apart.
    return value;
  }
  if (!base64) return json;
  try {
    // Compact JSON.stringify escapes every control character (< 0x20), so any
    // unit outside 0x20-0x7f is non-ASCII. Scanning before TextEncoder avoids
    // allocating and discarding a full UTF-8 buffer on pure-ASCII reads.
    if (!/[^\x20-\x7f]/.test(json)) return json;
    const Encoder = globalThis.TextEncoder;
    const encode: unknown = typeof Encoder === 'function' ? Encoder.prototype.encode : undefined;
    const toBase64: unknown = typeof Uint8Array === 'function' ? (Uint8Array.prototype as { toBase64?: unknown }).toBase64 : undefined;
    if (
      typeof encode === 'function' &&
      typeof toBase64 === 'function' &&
      /^function TextEncoder\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(Encoder)) &&
      /^function encode\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(encode)) &&
      /^function toBase64\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(toBase64))
    ) {
      const sent: unknown = toBase64.call(encode.call(new Encoder(), json));
      if (typeof sent === 'string') return `b:${sent}`;
    }
  } catch {
    // An encoder the page broke leaves the JSON text, which needs none.
  }
  return json;
}

/**
 * Decodes what `encodeJsonTransfer` answered back into the value it encoded.
 * Unchecked: the caller holds the page's answer to no more than the page's
 * structured answer would be held.
 */
export function decodeJsonTransfer<T extends object>(answer: JsonTransfer<T>): T {
  if (typeof answer !== 'string') return answer;
  const json = answer.startsWith('b:') ? Buffer.from(answer.slice(2), 'base64').toString('utf8') : answer;
  // oxlint-disable-next-line e2e/no-unchecked-json -- the page's own answer, as unchecked as its structured one
  return JSON.parse(json) as T;
}
