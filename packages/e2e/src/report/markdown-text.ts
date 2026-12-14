/**
 * Text on its way into markdown: escaped, clipped, one line. Shared by the
 * run page (`markdown.ts`) and the trace pages (`failure-text.ts`),
 * so both treat what a test wrote the same way.
 */

import { collapseText } from '@e2e-dev/core/lib/internal/text';
import { ellipsize, formatMinutes } from './format.ts';

/** Text widths, in code points. */
export const MAX_CELL_CHARS = 240;
export const MAX_PATH_CHARS = 200;
export const MAX_TITLE_CHARS = 120;
export const MAX_ID_CHARS = 64;
export const MAX_LABEL_CHARS = 60;

/**
 * A token GitHub turns into a link on its own: a mention or an email address
 * (`@` before a letter or digit), an issue reference (`#` or `GH-` before a
 * digit), a URL with a scheme, or a `www.` host. Entities and backslashes do
 * not stop the mention and issue filters, which run on the rendered text; a
 * code span does, and it also stops the URL autolinks.
 */
const LINKABLE_TOKEN = /@[A-Za-z0-9]|#\d|\bGH-\d|:\/\/|\bwww\./i;

/**
 * What opens a block construct at the start of a line: an ordered list
 * marker, or the first character of a heading, a list item, a thematic break,
 * or a setext underline.
 */
const BLOCK_OPENER = /^(\d{1,9})([.)])(?=\s|$)|^[#+=_-]/;

/** A letter or digit: an underscore between two of them is inside a word. */
const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Where the text goes. `table` is a table cell, where a code span's `|` has
 * to be escaped (GFM splits the row before it reads code spans, then drops
 * the backslash). Anywhere else that backslash shows, so it is left out.
 */
export interface MarkdownPlace {
  readonly table?: boolean | undefined;
}

/**
 * Text safe inside a table cell, a list item, or at the start of a line: one
 * line, clipped by code point so an emoji at the cut survives whole, markdown
 * that could open a construct escaped, ampersands and angle brackets as
 * entities so no HTML or entity gets through, and the cell separator
 * escaped (inside a code span, only `place.table`). A token GitHub would
 * link on its own (a mention, an issue number, a URL) is shown as code, the
 * one rendering GitHub's autolink filters leave alone, so screen text from
 * the app under test cannot notify anyone or plant a link in a pull request
 * comment. An underscore inside a word stays: GitHub
 * never reads it as emphasis there, and error codes are full of them. One at
 * the edge of a word is escaped, so `__proto__` or `_id_` is not bold or italic.
 */
export function cell(text: string, max = MAX_CELL_CHARS, place: MarkdownPlace = {}): string {
  const line = ellipsize(collapseText(text), max)
    .split(' ')
    .map((token) => (LINKABLE_TOKEN.test(token) ? codeSpan(token, place) : escapeInline(token)))
    .join(' ');
  return line.replace(BLOCK_OPENER, (opener, digits: string | undefined, mark: string | undefined) =>
    digits === undefined ? `\\${opener}` : `${digits}\\${mark}`,
  );
}

/**
 * Inline markdown a token could open, escaped; ampersands and angle brackets
 * become entities. The ampersand goes first, so the entities this writes are
 * not escaped again and text that already reads as an entity (`&copy;`) shows
 * as written instead of rendering as the character.
 */
function escapeInline(text: string): string {
  return text
    .replace(/[\\`*[\]~|]/g, (char) => `\\${char}`)
    .replace(/_+/g, escapeEdgeUnderscores)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * A run of underscores, escaped unless it sits between two letters or digits
 * (`ERROR_CODE`), where GitHub never reads it as emphasis, or is the whole
 * token, which has nothing to emphasize. One at the edge of a word can open
 * or close emphasis (`__proto__`, `_id_`), so each underscore gets a backslash.
 */
function escapeEdgeUnderscores(run: string, offset: number, token: string): string {
  const before = token[offset - 1];
  const after = token[offset + run.length];
  if (before === undefined && after === undefined) return run;
  if (before !== undefined && after !== undefined && WORD_CHAR.test(before) && WORD_CHAR.test(after)) return run;
  return run.replaceAll('_', '\\_');
}

/**
 * A code span around text that may hold backticks: the delimiter is one
 * backtick longer than the longest run inside and, when longer than one,
 * padded with a space GFM strips, so no character of the text is lost. In a
 * table the cell separator is escaped, which GFM honours inside a span there;
 * outside one a backslash in a code span is literal, so the text goes as is.
 */
function codeSpan(text: string, place: MarkdownPlace): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = '`'.repeat(longest + 1);
  const inner = place.table === true ? text.replaceAll('|', '\\|') : text;
  return longest === 0 ? `${fence}${inner}${fence}` : `${fence} ${inner} ${fence}`;
}

/** A path or label inside backticks: only the cell separator is escaped, in a table; a backtick inside lengthens the delimiter. */
export function code(text: string, max = MAX_CELL_CHARS, place: MarkdownPlace = {}): string {
  return codeSpan(ellipsize(collapseText(text), max), place);
}

/**
 * A URL inside a markdown link destination. The caller chose it, but a
 * character that closes the destination or breaks it must not get through
 * to the rendered page, so those are percent-encoded.
 */
function href(url: string): string {
  return collapseText(url).replace(/[\s()<>]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

export function link(text: string, url: string): string {
  return `[${text}](${href(url)})`;
}

export function formatDuration(ms: number): string {
  const rounded = Math.round(ms);
  if (rounded < 1_000) return `${rounded}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  return formatMinutes(ms);
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
