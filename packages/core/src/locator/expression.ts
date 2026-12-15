/** Immutable locator expression construction. */

import type { LocatorExpression, SemanticQuery } from '../engine/surface.ts';
import { bound, describePattern, toTextPattern, type TextPattern } from '../internal/text.ts';
import { redactDiagnostic, TestError, type ErrorDetails } from '../internal/errors.ts';
import type { Role, RoleAlias, RoleOptions, TextMatch, TextMatchOptions } from '../types.ts';

/** The alias spellings `getByRole` takes, onto the role every engine speaks. */
const ROLE_ALIASES: ReadonlyMap<string, Role> = new Map([['img', 'image']]);

/** The vocabulary role behind a `getByRole` or `toHaveRole` argument; a role is its own. */
export function canonicalRole(role: Role | RoleAlias): Role {
  return ROLE_ALIASES.get(role) ?? (role as Role);
}

/** Builds a role query expression. */
export function roleQuery(
  role: Role | RoleAlias,
  options: RoleOptions | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  const states: Record<string, boolean> = {};
  for (const key of ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const) {
    const value = options?.[key];
    if (value !== undefined) states[key] = value;
  }
  const query: SemanticQuery = {
    kind: 'role',
    value: { kind: 'string', value: canonicalRole(role), exact: true },
    ...(options?.name !== undefined
      ? { name: toTextPattern(options.name, { exact: options.exact ?? true }) }
      : {}),
    ...(Object.keys(states).length > 0 ? { states } : {}),
    ...(options?.level === undefined ? {} : { level: options.level }),
    ...visibility(options),
  };
  return scoped({ kind: 'query', query }, scope);
}

/** The `visible` predicate is only meaningful when set; false is the default and is dropped. */
function visibility(options: { visible?: boolean } | undefined): { visible: true } | Record<never, never> {
  return options?.visible === true ? { visible: true } : {};
}

/** Builds a text-family query expression (label, placeholder, text, displayValue). */
export function textQuery(
  kind: 'label' | 'placeholder' | 'text' | 'displayValue',
  text: TextMatch,
  options: TextMatchOptions | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  return scoped(
    {
      kind: 'query',
      query: {
        kind,
        value: toTextPattern(text, { exact: options?.exact ?? true }),
        ...visibility(options),
      },
    },
    scope,
  );
}

/** Builds a test-id query expression. */
export function testIdQuery(
  id: TextMatch,
  options: { visible?: boolean } | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  return scoped(
    {
      kind: 'query',
      query: {
        kind: 'testId',
        value: toTextPattern(id, { exact: true }),
        ...visibility(options),
      },
    },
    scope,
  );
}

function scoped(
  expression: Extract<LocatorExpression, { kind: 'query' }>,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  if (scope === undefined) return expression;
  return { ...expression, scope };
}

/** Builds a filter expression; an empty filter object is an immediate error. */
export function filterExpression(
  source: LocatorExpression,
  options: { hasText?: TextMatch; hasNotText?: TextMatch; has?: LocatorExpression; hasNot?: LocatorExpression },
): LocatorExpression {
  if (
    options.hasText === undefined &&
    options.hasNotText === undefined &&
    options.has === undefined &&
    options.hasNot === undefined
  ) {
    throw new TestError('INVALID_LOCATOR', 'filter() requires hasText, hasNotText, has, and/or hasNot');
  }
  return {
    kind: 'filter',
    source,
    ...(options.hasText !== undefined ? { hasText: toTextPattern(options.hasText, { exact: false }) } : {}),
    ...(options.hasNotText !== undefined ? { hasNotText: toTextPattern(options.hasNotText, { exact: false }) } : {}),
    ...(options.has !== undefined ? { has: options.has } : {}),
    ...(options.hasNot !== undefined ? { hasNot: options.hasNot } : {}),
  };
}

/** Builds an index expression; negative indices are errors. */
export function indexExpression(
  source: LocatorExpression,
  index: number | 'first' | 'last',
): LocatorExpression {
  if (typeof index === 'number' && (!Number.isInteger(index) || index < 0)) {
    throw new TestError('INVALID_LOCATOR', `nth() index must be a nonnegative integer, got ${index}`);
  }
  return { kind: 'index', source, index };
}

/**
 * The prefixes of a filtered locator's chain, innermost first: the base and
 * every `filter` or `index` step applied over it. Empty when the chain has
 * no filter step, since a plain query or a custom node has no step a
 * candidate count can explain. A union at the base counts once like any other
 * base; the walk stops there and never descends into its two sides.
 */
export function filterSpine(expression: LocatorExpression): LocatorExpression[] {
  const steps: LocatorExpression[] = [];
  let current = expression;
  let filtered = false;
  while (current.kind === 'filter' || current.kind === 'index') {
    if (current.kind === 'filter') filtered = true;
    steps.push(current);
    current = current.source;
  }
  if (!filtered) return [];
  return [current, ...steps.toReversed()];
}

/**
 * What an expression asks for, as the facts a failure report keeps beside
 * the rendered locator: the role and name of a role query, the text a label,
 * placeholder, text, or value query looks for, or a string test id (a
 * pattern's source is no id to compare nodes with). A filter or index answers
 * for the query under it, and a custom node for its `source` when it wraps
 * one; a custom node with none has no semantic hint to give.
 */
export function expressionHints(expression: LocatorExpression): Pick<ErrorDetails, 'role' | 'name' | 'testId'> {
  switch (expression.kind) {
    case 'union':
      return {};
    case 'query': {
      const { query } = expression;
      const value = patternText(query.value);
      if (query.kind === 'role') {
        return { role: value, ...(query.name === undefined ? {} : { name: patternText(query.name) }) };
      }
      if (query.kind === 'testId') return query.value.kind === 'string' ? { testId: value } : {};
      return { name: value };
    }
    case 'filter':
    case 'index':
      return expressionHints(expression.source);
    case 'custom':
      return expression.source === undefined ? {} : expressionHints(expression.source);
  }
}

function patternText(pattern: TextPattern): string {
  return pattern.kind === 'string' ? pattern.value : pattern.source;
}

/** Characters of a custom node's JSON value a description shows. */
const MAX_CUSTOM_VALUE_CHARS = 200;

/** Renders an expression for diagnostics. */
export function describeExpression(expression: LocatorExpression): string {
  switch (expression.kind) {
    case 'union':
      return `${describeExpression(expression.left)}.or(${describeExpression(expression.right)})`;
    case 'query': {
      const query = expression.query;
      const value = describePattern(query.value);
      const name = query.name === undefined ? '' : `, name: ${describePattern(query.name)}`;
      // Every option a query was built with, so two locators that differ by one read apart in a failure.
      const loose = [query.value, query.name].some((pattern) => pattern?.kind === 'string' && !pattern.exact);
      const exact = loose ? ', exact: false' : '';
      const level = query.level === undefined ? '' : `, level: ${query.level}`;
      const states = Object.entries(query.states ?? {}).map(([state, on]) => `, ${state}: ${on}`).join('');
      const visible = query.visible === true ? ', visible: true' : '';
      const scope = expression.scope === undefined ? '' : `${describeExpression(expression.scope)} >> `;
      return `${scope}getBy${query.kind[0]!.toUpperCase()}${query.kind.slice(1)}(${value}${name}${exact}${level}${states}${visible})`;
    }
    case 'filter': {
      const parts: string[] = [];
      if (expression.hasText !== undefined) parts.push(`hasText: ${describePattern(expression.hasText)}`);
      if (expression.hasNotText !== undefined) parts.push(`hasNotText: ${describePattern(expression.hasNotText)}`);
      if (expression.has !== undefined) parts.push(`has: ${describeExpression(expression.has)}`);
      if (expression.hasNot !== undefined) parts.push(`hasNot: ${describeExpression(expression.hasNot)}`);
      return `${describeExpression(expression.source)}.filter({ ${parts.join(', ')} })`;
    }
    case 'index':
      return typeof expression.index === 'number'
        ? `${describeExpression(expression.source)}.nth(${expression.index})`
        : `${describeExpression(expression.source)}.${expression.index}()`;
    case 'custom': {
      const scope = expression.scope === undefined ? '' : `${describeExpression(expression.scope)} >> `;
      const source = expression.source === undefined ? '' : describeExpression(expression.source);
      // Each string redacted before JSON escapes it (a secret holding `"`, `\`, or a control character would match no more once escaped),
      // then the whole, then cut: a secret cut first would no longer match, and its head would show.
      const value = bound(redactDiagnostic(customValueJson(expression.value)), MAX_CUSTOM_VALUE_CHARS);
      // The two a browser engine builds read as the calls that made them.
      if (expression.type === 'selector' && typeof expression.value === 'string') {
        return `${scope}locator(${value})${source === '' ? '' : ` >> ${source}`}`;
      }
      if (expression.type === 'frame' && typeof expression.value === 'string' && source !== '') {
        return `${scope}frameLocator(${value}) >> ${source}`;
      }
      return `${scope}custom(${JSON.stringify(expression.type)}, ${value})${source === '' ? '' : ` >> ${source}`}`;
    }
  }
}

/** How deep a custom value is shown, `toJSON` results included, before the rest reads as a marker. */
const MAX_CUSTOM_VALUE_DEPTH = 32;

/** A custom value as JSON for a diagnostic, which never throws: a value JSON cannot hold reads as a marker. */
function customValueJson(value: unknown): string {
  try {
    return JSON.stringify(redactStrings(value)) ?? 'null';
  } catch {
    return '"[Unserializable]"';
  }
}

/**
 * `value` with every string in it, keys included, passed through the
 * diagnostic redactor, as `JSON.stringify` would see it: a `toJSON` is read
 * first. What `JSON.stringify` refuses or could not end on becomes a marker:
 * a cycle, a BigInt, a value nested past `MAX_CUSTOM_VALUE_DEPTH` (a
 * `toJSON` that returns a fresh object each time included), and one whose
 * `toJSON` or getters throw.
 */
function redactStrings(value: unknown, ancestors: readonly object[] = []): unknown {
  if (typeof value === 'string') return redactDiagnostic(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.includes(value)) return '[Circular]';
  if (ancestors.length >= MAX_CUSTOM_VALUE_DEPTH) return '[Nested]';
  const inside = [...ancestors, value];
  try {
    const json: unknown = typeof (value as { toJSON?: unknown }).toJSON === 'function' ? (value as { toJSON(): unknown }).toJSON() : value;
    if (json !== value) return redactStrings(json, inside);
    if (Array.isArray(value)) return value.map((each: unknown) => redactStrings(each, inside));
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [redactDiagnostic(key), redactStrings(each, inside)]));
  } catch {
    return '[Unreadable]';
  }
}
