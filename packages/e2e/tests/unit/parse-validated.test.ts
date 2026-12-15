/** Text-mode model replies: one JSON value, optionally inside a code fence, read in linear time. */

import { describe, expect, it } from 'vitest';
import { parseValidated } from '@e2e-dev/core/lib/agent/model/adapter';

const ANY = { validate: (value: unknown) => ({ ok: true as const, value }) };

describe('parseValidated', () => {
  it('reads a bare value, a fenced one, and one fenced as json', () => {
    expect(parseValidated(ANY, ' {"total": 3} ')).toEqual({ total: 3 });
    expect(parseValidated(ANY, '```\n{"total": 3}\n```')).toEqual({ total: 3 });
    expect(parseValidated(ANY, '```json\n{"total": 3}\n```')).toEqual({ total: 3 });
  });

  it.each([
    ['JSON', '```JSON\n{"total": 3}\n```'],
    ['Json', '```Json\n{"total": 3}\n```'],
    ['jsonc', '```jsonc\n{"total": 3}\n```'],
    ['JSON with CRLF', '```JSON\r\n{"total": 3}\r\n```'],
    ['json on one line', '```json {"total": 3}```'],
    ['json on one line with no space', '```json{"total": 3}```'],
    ['jsonc on one line with no space', '```jsonc{"total": 3}```'],
  ])('reads a fence tagged %s', (_name, text) => {
    expect(parseValidated(ANY, text)).toEqual({ total: 3 });
  });

  it.each([
    ['jsontrue', '```jsontrue```'],
    ['jsoncfalse', '```jsoncfalse```'],
    ['json5', '```json5\n{"total": 3}\n```'],
    ['json, with text after the fence', '```json\n{"total": 3}\n```\nDone.'],
    ['jsonc, with a comment', '```jsonc\n// the sum\n{"total": 3}\n```'],
    ['json after a space', '``` json\n{"total": 3}\n```'],
  ])('refuses a fence tagged %s', (_name, text) => {
    expect(() => parseValidated(ANY, text)).toThrow(expect.objectContaining({ code: 'MODEL_OUTPUT_INVALID' }));
  });

  it('refuses an unclosed fence before a long whitespace run without backtracking over it', () => {
    const started = performance.now();
    expect(() => parseValidated(ANY, `\`\`\`${' '.repeat(300_000)}x`)).toThrow(
      expect.objectContaining({ code: 'MODEL_OUTPUT_INVALID' }),
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
