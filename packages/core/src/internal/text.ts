/** Text normalization and matching rules. */

import { types } from 'node:util';
import type { TextPattern } from '../engine/contract.ts';
import type { TextMatch } from '../types.ts';
import { sanitizeText, TestError } from './errors.ts';
import { compilePattern } from './regexp.ts';

export type { TextPattern };

/** Caps prose at `maxChars`, marking the cut with an ellipsis; a cut never splits a character in two (a surrogate pair). */
export function bound(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Whether `bound(text, maxChars)` could equal what `bound` makes of a
 * different text: it cuts `text`, or `text` already ends like a cut.
 */
export function boundIsAmbiguous(text: string, maxChars: number): boolean {
  return text.length > maxChars || (text.length >= maxChars - 1 && text.endsWith('…'));
}

/**
 * Normalizes text by trimming leading/trailing whitespace and replacing every
 * nonempty run of Unicode whitespace with one ASCII space.
 */
export function normalizeText(text: string): string {
  // Most node labels already use single ASCII spaces.
  if (!/\s\s|[^\S ]/u.test(text)) return text.trim();
  return text.replace(/\s+/gu, ' ').trim();
}

/** Whether `text` contains any code unit above ASCII (`0x7f`). */
function hasNonAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

/**
 * Normalizes text for matching: trims, collapses Unicode whitespace runs
 * (including NBSP `\u00A0`) to one ASCII space, and normalizes Unicode to NFC
 * so decomposed strings (such as macOS Accessibility NFD names) match NFC
 * queries and vice versa.
 */
function normalizeForMatch(text: string): string {
  const collapsed = normalizeText(text);
  return hasNonAscii(collapsed) ? collapsed.normalize('NFC') : collapsed;
}

/** Characters that act as RegExp syntax outside character classes and escapes. */
const REGEXP_SYNTAX_CHARS = new Set(['^', '$', '.', '*', '+', '?', '(', ')', '{', '}', '|', '/']);

/** Whether a RegExp quantifier (`?`, `*`, `+`, or `{n}` / `{n,}` / `{n,m}`) starts at `source[index]`. */
function isQuantifierAt(source: string, index: number): boolean {
  const ch = source[index];
  if (ch === '?' || ch === '*' || ch === '+') return true;
  if (ch !== '{') return false;
  return /^\{[0-9]+(?:,[0-9]*)?\}/.test(source.slice(index));
}

/** Length of an escape sequence starting at `source[index]` (`\\`). */
function escapeSequenceLength(source: string, index: number, unicodeMode: boolean): number {
  const next = source[index + 1];
  if (next === undefined) return 1;
  if (next === 'x') {
    return /^[0-9a-fA-F]{2}/.test(source.slice(index + 2, index + 4)) ? 4 : 2;
  }
  if (next === 'u') {
    if (source[index + 2] === '{') {
      const close = source.indexOf('}', index + 3);
      return close === -1 ? 2 : close - index + 1;
    }
    return /^[0-9a-fA-F]{4}/.test(source.slice(index + 2, index + 6)) ? 6 : 2;
  }
  if (next === 'c') {
    return /^[A-Za-z]/.test(source[index + 2] ?? '') ? 3 : 2;
  }
  if (next === 'p' || next === 'P' || next === 'q') {
    if (source[index + 2] === '{') {
      const close = source.indexOf('}', index + 3);
      return close === -1 ? 2 : close - index + 1;
    }
    return 2;
  }
  if (next === 'k' && source[index + 2] === '<') {
    const close = source.indexOf('>', index + 3);
    return close === -1 ? 2 : close - index + 1;
  }
  if (unicodeMode && index + 2 < source.length) {
    const lead = source.charCodeAt(index + 1);
    const trail = source.charCodeAt(index + 2);
    if (lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff) return 3;
  }
  return 2;
}

/** Length of a `(?...)` group header starting at `source[index]`, or 0 if not one. */
function groupHeaderLength(source: string, index: number): number {
  if (source[index] !== '(' || source[index + 1] !== '?') return 0;
  const third = source[index + 2];
  if (third === '<') {
    const fourth = source[index + 3];
    if (fourth === '=' || fourth === '!') return 4;
    const close = source.indexOf('>', index + 3);
    return close === -1 ? 2 : close - index + 1;
  }
  if (third === '=' || third === '!' || third === ':') return 3;
  // ES2025 modifier group header such as `(?i:...)` or `(?im-s:...)`.
  let end = index + 2;
  while (end < source.length && /[a-zA-Z-]/.test(source[end]!)) end += 1;
  if (source[end] === ':') return end - index + 1;
  return 2;
}

/**
 * Normalizes safe literal non-ASCII runs in a regexp source to NFC without
 * touching escapes, character classes, group headers, or atoms followed by
 * quantifiers.
 */
function normalizeRegexpSource(source: string, flags: string): string {
  if (!hasNonAscii(source)) return source;
  const vMode = flags.includes('v');
  const unicodeMode = vMode || flags.includes('u');
  let out = '';
  let index = 0;
  let charClassDepth = 0;

  while (index < source.length) {
    const ch = source[index]!;
    if (charClassDepth > 0) {
      if (ch === '\\') {
        const len = index + 1 < source.length ? 2 : 1;
        out += source.slice(index, index + len);
        index += len;
        continue;
      }
      if (vMode && ch === '[') charClassDepth += 1;
      else if (ch === ']') charClassDepth -= 1;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === '[') {
      charClassDepth = 1;
      out += ch;
      index += 1;
      continue;
    }
    if (ch === '\\') {
      const len = escapeSequenceLength(source, index, unicodeMode);
      out += source.slice(index, index + len);
      index += len;
      continue;
    }
    const headerLen = groupHeaderLength(source, index);
    if (headerLen > 0) {
      out += source.slice(index, index + headerLen);
      index += headerLen;
      continue;
    }
    if (REGEXP_SYNTAX_CHARS.has(ch)) {
      out += ch;
      index += 1;
      continue;
    }

    const start = index;
    while (index < source.length) {
      const next = source[index]!;
      if (next === '\\' || next === '[' || REGEXP_SYNTAX_CHARS.has(next)) break;
      index += 1;
    }
    const chunk = source.slice(start, index);
    if (!hasNonAscii(chunk)) {
      out += chunk;
      continue;
    }
    if (isQuantifierAt(source, index)) {
      let split = chunk.length - 1;
      if (unicodeMode && split > 0) {
        const lead = chunk.charCodeAt(split - 1);
        const trail = chunk.charCodeAt(split);
        if (lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff) split -= 1;
      }
      const prefix = chunk.slice(0, split);
      out += (hasNonAscii(prefix) ? prefix.normalize('NFC') : prefix) + chunk.slice(split);
    } else {
      out += chunk.normalize('NFC');
    }
  }

  return out;
}

/**
 * Normalizes text that may carry control characters: sanitized first, then
 * whitespace-collapsed. The one-line form of screen text that reaches models,
 * trace descriptors, and terminals.
 */
export function collapseText(text: string): string {
  return normalizeText(sanitizeText(text));
}

/** Whether `value` is a `TextMatch`: a string, or a RegExp from any realm. */
export function isTextMatch(value: unknown): value is TextMatch {
  return typeof value === 'string' || types.isRegExp(value);
}

/**
 * Converts a public TextMatch plus options into the wire TextPattern form.
 * Anything but a string or a RegExp (from any realm), such as a
 * Playwright-style predicate, is `INVALID_ARGUMENT`: read as a regexp it would
 * have no source and match everything.
 */
export function toTextPattern(match: TextMatch, options?: { exact?: boolean }): TextPattern {
  if (typeof match === 'string') {
    return { kind: 'string', value: match, exact: options?.exact ?? true };
  }
  if (!types.isRegExp(match)) {
    throw new TestError('INVALID_ARGUMENT', `pattern must be a string or RegExp, got ${typeof match}`);
  }
  return { kind: 'regexp', source: match.source, flags: normalizeRegexpFlags(match.flags) };
}

/** Sorts and de-duplicates regexp flags into canonical d,g,i,m,s,u,v,y order. */
export function normalizeRegexpFlags(flags: string): string {
  const order = ['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'];
  const present = new Set(flags.split(''));
  return order.filter((flag) => present.has(flag)).join('');
}

/** How a text matcher reads the two strings it compares. */
export interface TextComparison {
  /** `contains` accepts the expected string anywhere in the actual one; a regexp is tested the same way in both modes. */
  readonly mode: 'equals' | 'contains';
  /** Whether both sides are whitespace-normalized first (and Unicode-NFC-normalized unless `normalizeUnicode` is `false`). `false` compares the raw strings, as a form control's value is. */
  readonly normalize: boolean;
  /** Whether normalized matching also composes Unicode to NFC (defaults to `true` when `normalize` is `true`). */
  readonly normalizeUnicode?: boolean | undefined;
  /** Compares a string pattern case-insensitively. A RegExp reads case from its flags; `withIgnoreCase` sets them. */
  readonly ignoreCase?: boolean | undefined;
}

/** How `matchesText` reads both sides: whitespace- and NFC-normalized, a string pattern compared whole. */
const DEFAULT_MATCH_COMPARISON: TextComparison = { mode: 'equals', normalize: true };

/**
 * Matches normalized text against a pattern. Both sides are whitespace- and
 * Unicode-NFC-normalized before matching. String matching is exact by default;
 * `exact: false` is case-insensitive substring matching. Regular expressions
 * use ECMAScript semantics with lastIndex reset before every match.
 */
export function matchesText(actual: string, pattern: TextPattern): boolean {
  return compareText(actual, pattern, DEFAULT_MATCH_COMPARISON);
}

/**
 * The one text-matching rule, compiled once for a pattern that is tested
 * against many strings (every node of a tree): the pattern side is
 * normalized and case-folded here, not on every call. `mode` applies only to
 * exact string patterns: regexps and case-insensitive substrings read the
 * same way in both. `normalize: false` leaves whitespace and Unicode form
 * alone on both sides, for a field the platform reports verbatim. The default
 * reads as `matchesText` does.
 */
export function compileTextMatcher(
  pattern: TextPattern,
  comparison: TextComparison = DEFAULT_MATCH_COMPARISON,
): (actual: string) => boolean {
  const normalizeUnicode = comparison.normalize && comparison.normalizeUnicode !== false;
  const read = !comparison.normalize
    ? (text: string): string => text
    : normalizeUnicode
      ? normalizeForMatch
      : normalizeText;
  if (pattern.kind === 'regexp') {
    const { source, flags } = pattern;
    const normalizedSource = normalizeUnicode ? normalizeRegexpSource(source, flags) : source;
    // An invalid pattern only fails when a candidate is tested.
    let rawTest: ((input: string) => boolean) | undefined;
    let normalizedTest: ((input: string) => boolean) | undefined;
    return (actual) => {
      rawTest ??= compilePattern(source, flags);
      if (!comparison.normalize) return rawTest(actual);
      const collapsed = normalizeText(actual);
      if (rawTest(collapsed)) return true;
      if (!normalizeUnicode) return false;
      const nfc = hasNonAscii(collapsed) ? collapsed.normalize('NFC') : collapsed;
      if (normalizedSource === source) return nfc !== collapsed && rawTest(nfc);
      normalizedTest ??= compilePattern(normalizedSource, flags);
      return normalizedTest(nfc);
    };
  }
  const foldLower = (text: string): string => {
    const folded = read(text).toLowerCase();
    // Lowercasing can yield a non-NFC sequence (e.g. Greek `ΜΑΪ́ΟΥ` -> `μαΐου`), so re-compose under NFC mode.
    return normalizeUnicode && hasNonAscii(folded) ? folded.normalize('NFC') : folded;
  };
  if (!pattern.exact) {
    const needle = foldLower(pattern.value);
    return (actual) => foldLower(actual).includes(needle);
  }
  const prepare = comparison.ignoreCase === true ? foldLower : read;
  const expected = prepare(pattern.value);
  return comparison.mode === 'equals'
    ? (actual) => prepare(actual) === expected
    : (actual) => prepare(actual).includes(expected);
}

/** `compileTextMatcher` for one comparison. */
export function compareText(actual: string, pattern: TextPattern, comparison: TextComparison): boolean {
  return compileTextMatcher(pattern, comparison)(actual);
}

/**
 * The pattern under Playwright's `ignoreCase`: `true` adds a RegExp's `i`
 * flag, `false` removes it, `undefined` keeps the flags it came with. A string
 * pattern is returned as it is; `compareText` folds its case.
 */
export function withIgnoreCase(pattern: TextPattern, ignoreCase: boolean | undefined): TextPattern {
  if (pattern.kind !== 'regexp' || ignoreCase === undefined) return pattern;
  const flags = pattern.flags.replace('i', '');
  return { ...pattern, flags: normalizeRegexpFlags(ignoreCase ? `${flags}i` : flags) };
}

/** Renders a pattern for diagnostics. */
export function describePattern(pattern: TextPattern): string {
  if (pattern.kind === 'string') return JSON.stringify(pattern.value);
  return `/${pattern.source}/${pattern.flags}`;
}
