import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { bound, boundIsAmbiguous, compareText, compileTextMatcher, matchesText, normalizeRegexpFlags, normalizeText, toTextPattern } from '@e2e-dev/core/lib/internal/text';

describe('normalizeText', () => {
  it('trims and collapses unicode whitespace runs to one ASCII space', () => {
    expect(normalizeText('  a \t\n b\u00a0c ')).toBe('a b c');
    expect(normalizeText('\u2003x\u2003')).toBe('x');
  });
});

describe('compileTextMatcher', () => {
  it.each(['g', 'y'])('starts each candidate at the beginning with flag %s', (flags) => {
    const matches = compileTextMatcher({ kind: 'regexp', source: '^Buy now$', flags });
    expect([' Buy now ', 'Buy\u00a0now', 'Buy  now', 'Buy later', 'Buy now'].map(matches)).toEqual([true, true, true, false, true]);
  });

  it('only rejects an invalid expression when a candidate is tested', () => {
    const matches = compileTextMatcher({ kind: 'regexp', source: '(', flags: '' });
    expect(() => matches('candidate')).toThrow(SyntaxError);
  });
});

describe('matchesText', () => {
  it('string matching is exact by default', () => {
    expect(matchesText('Sign in', { kind: 'string', value: 'Sign in', exact: true })).toBe(true);
    expect(matchesText('Sign in now', { kind: 'string', value: 'Sign in', exact: true })).toBe(false);
    expect(matchesText('  Sign\n in ', { kind: 'string', value: 'Sign in', exact: true })).toBe(true);
  });

  it('exact:false is case-insensitive substring matching', () => {
    expect(matchesText('Sign In Now', { kind: 'string', value: 'sign in', exact: false })).toBe(true);
    expect(matchesText('Sign In Now', { kind: 'string', value: 'log in', exact: false })).toBe(false);
  });
});

describe('compareText', () => {
  const contains = { mode: 'contains', normalize: true } as const;
  const raw = { mode: 'equals', normalize: false } as const;

  it('contains mode uses a case-sensitive substring for an exact string', () => {
    expect(compareText('Hello World', { kind: 'string', value: 'World', exact: true }, contains)).toBe(true);
    expect(compareText('Hello World', { kind: 'string', value: 'world', exact: true }, contains)).toBe(false);
  });

  it('folds case for an exact string under ignoreCase, and always for a non-exact one', () => {
    const folded = { mode: 'equals', normalize: true, ignoreCase: true } as const;
    expect(compareText('  HELLO   world ', { kind: 'string', value: 'hello world', exact: true }, folded)).toBe(true);
    expect(compareText('Hello World!', { kind: 'string', value: 'hello world', exact: true }, folded)).toBe(false);
    expect(compareText('Hello World!', { kind: 'string', value: 'WORLD', exact: true }, { ...folded, mode: 'contains' })).toBe(true);
    expect(compareText('Hello World!', { kind: 'string', value: 'WORLD', exact: false }, raw)).toBe(true);
  });

  it('normalize: false compares the raw strings, newlines and trailing spaces included', () => {
    const value = 'line1\n\nline2  ';
    expect(compareText(value, { kind: 'string', value: 'line1 line2', exact: true }, raw)).toBe(false);
    expect(compareText(value, { kind: 'string', value, exact: true }, raw)).toBe(true);
    expect(compareText(value, { kind: 'regexp', source: '^line1\\n\\nline2 {2}$', flags: '' }, raw)).toBe(true);
    expect(compareText(value, { kind: 'string', value: 'line1 line2', exact: true }, { ...raw, normalize: true })).toBe(true);
  });
});

describe('toTextPattern', () => {
  it('defaults strings to exact', () => {
    expect(toTextPattern('x')).toEqual({ kind: 'string', value: 'x', exact: true });
    expect(toTextPattern('x', { exact: false })).toEqual({ kind: 'string', value: 'x', exact: false });
  });

  it('serializes regexps with normalized flags', () => {
    expect(toTextPattern(/ab/gi)).toEqual({ kind: 'regexp', source: 'ab', flags: 'gi' });
  });

  it('accepts a RegExp from another realm', () => {
    expect(toTextPattern(runInNewContext('/ab/i') as RegExp)).toEqual({ kind: 'regexp', source: 'ab', flags: 'i' });
  });

  it('rejects anything but a string or a RegExp instead of matching everything', () => {
    for (const match of [(text: string) => text === 'x', { source: 'x', flags: '' }, undefined, null, 1]) {
      expect(() => toTextPattern(match as unknown as RegExp)).toThrow(
        expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('string or RegExp') }),
      );
    }
  });
});

describe('normalizeRegexpFlags', () => {
  it('sorts into canonical d,g,i,m,s,u,v,y order and de-duplicates', () => {
    expect(normalizeRegexpFlags('gid')).toBe('dgi');
    expect(normalizeRegexpFlags('yusmig')).toBe('gimsuy');
  });
});

describe('bound', () => {
  it('keeps text within its cap whole, and cuts longer text with an ellipsis, never through a surrogate pair', () => {
    expect(bound('short', 10)).toBe('short');
    expect(bound('abcdefghij', 5)).toBe('abcd…');
    // The cut lands between the halves of 😀; it steps back rather than leave half a character.
    expect(bound(`abc😀def`, 5)).toBe('abc…');
    expect(bound(`ab😀def`, 5)).toBe('ab😀…');
  });
});

describe('boundIsAmbiguous', () => {
  it('holds for text bound cuts and for text that ends like one of its cuts, and for nothing else', () => {
    expect(boundIsAmbiguous('abcdef', 5)).toBe(true);
    expect(boundIsAmbiguous('abcd…', 5)).toBe(true);
    expect(boundIsAmbiguous('abc…', 5)).toBe(true);
    expect(boundIsAmbiguous('abcde', 5)).toBe(false);
    expect(boundIsAmbiguous('ab…', 5)).toBe(false);
    expect(boundIsAmbiguous('loading…', 300)).toBe(false);
  });
});
