/**
 * Padded standard base64. One character class under a star and the padding
 * after it: no repeated group, so a multi-megabyte payload neither
 * backtracks nor overflows the stack.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Whether `text` is padded standard base64; the empty string is. */
export function isBase64(text: string): boolean {
  return text.length % 4 === 0 && BASE64.test(text);
}
