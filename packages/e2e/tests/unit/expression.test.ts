import { describe, expect, it } from 'vitest';
import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { setErrorRedactor } from '@e2e-dev/core/lib/internal/errors';
import {
  describeExpression,
  expressionHints,
  filterExpression,
  filterSpine,
  indexExpression,
  roleQuery,
  testIdQuery,
  textQuery,
} from '@e2e-dev/core/lib/locator/expression';

describe('locator expressions', () => {
  it('builds role queries with name and states', () => {
    const expression = roleQuery('button', { name: 'Save', checked: true }, undefined);
    expect(expression).toEqual({
      kind: 'query',
      query: {
        kind: 'role',
        value: { kind: 'string', value: 'button', exact: true },
        name: { kind: 'string', value: 'Save', exact: true },
        states: { checked: true },
      },
    });
  });

  it('rewrites the img alias to the image role before the expression is built', () => {
    expect(roleQuery('img', { name: 'Logo' }, undefined)).toEqual(roleQuery('image', { name: 'Logo' }, undefined));
    expect(roleQuery('img', undefined, undefined)).toMatchObject({
      query: { value: { kind: 'string', value: 'image', exact: true } },
    });
    expect(describeExpression(roleQuery('img', undefined, undefined))).toBe(describeExpression(roleQuery('image', undefined, undefined)));
  });

  it('carries visible: true on every query kind and drops the default', () => {
    expect(roleQuery('button', { visible: true }, undefined)).toMatchObject({ query: { visible: true } });
    expect(textQuery('text', 'Pro', { visible: true }, undefined)).toMatchObject({ query: { visible: true } });
    expect(testIdQuery('card', { visible: true }, undefined)).toMatchObject({ query: { visible: true } });
    expect(roleQuery('button', { visible: false }, undefined)).not.toHaveProperty('query.visible');
    expect(textQuery('label', 'Email', undefined, undefined)).not.toHaveProperty('query.visible');
    expect(testIdQuery('card', undefined, undefined)).not.toHaveProperty('query.visible');
  });

  it('describes a visible query so an ambiguity message shows the predicate', () => {
    expect(describeExpression(textQuery('text', 'Pro', { visible: true }, undefined))).toBe(
      'getByText("Pro", visible: true)',
    );
    expect(describeExpression(roleQuery('button', { name: 'Save', visible: true }, undefined))).toBe(
      'getByRole("button", name: "Save", visible: true)',
    );
  });

  it('renders level, states, and exact: false, so locators that differ by one option read apart', () => {
    expect(describeExpression(roleQuery('heading', { level: 2 }, undefined))).toBe('getByRole("heading", level: 2)');
    expect(describeExpression(roleQuery('checkbox', { name: 'Agree', checked: false }, undefined))).toBe(
      'getByRole("checkbox", name: "Agree", checked: false)',
    );
    expect(describeExpression(roleQuery('button', { name: 'Save', exact: false, pressed: true, disabled: false }, undefined))).toBe(
      'getByRole("button", name: "Save", exact: false, disabled: false, pressed: true)',
    );
    expect(describeExpression(textQuery('text', 'Pro', { exact: false }, undefined))).toBe('getByText("Pro", exact: false)');
    expect(describeExpression(textQuery('text', /pro/i, { exact: false }, undefined))).toBe('getByText(/pro/i)');
    expect(describeExpression(roleQuery('button', { name: 'Save' }, undefined))).toBe('getByRole("button", name: "Save")');
  });

  it('rejects empty filters', () => {
    const source = testIdQuery('card', undefined, undefined);
    expect(() => filterExpression(source, {})).toThrow(/hasText, hasNotText, has, and\/or hasNot/);
  });

  it('lists every prefix of a filtered chain, innermost first', () => {
    const base = roleQuery('listitem', undefined, undefined);
    const first = filterExpression(base, { hasText: 'Order' });
    const second = filterExpression(first, { has: roleQuery('button', undefined, undefined) });
    expect(filterSpine(second)).toEqual([base, first, second]);
  });

  it('follows an index step between filters', () => {
    const base = roleQuery('listitem', undefined, undefined);
    const filtered = filterExpression(base, { hasText: 'Order' });
    const indexed = indexExpression(filtered, 'first');
    const chained = filterExpression(indexed, { hasText: '1042' });
    expect(filterSpine(chained)).toEqual([base, filtered, indexed, chained]);
  });

  it('is empty without a filter step', () => {
    const base = roleQuery('listitem', undefined, undefined);
    expect(filterSpine(base)).toEqual([]);
    expect(filterSpine(indexExpression(base, 0))).toEqual([]);
    expect(filterSpine(textQuery('text', 'Pro', undefined, undefined))).toEqual([]);
  });

  it('is empty for a union of chains', () => {
    const base = roleQuery('listitem', undefined, undefined);
    const filtered = filterExpression(base, { hasText: 'Order' });
    const union: LocatorExpression = { kind: 'union', left: filtered, right: base };
    expect(filterSpine(union)).toEqual([]);
  });

  it('treats a union as a single base to count once, never descending into its sides', () => {
    const base = roleQuery('listitem', undefined, undefined);
    const other = roleQuery('button', undefined, undefined);
    const union: LocatorExpression = { kind: 'union', left: base, right: other };
    const filtered = filterExpression(union, { hasText: 'Order' });
    expect(filterSpine(filtered)).toEqual([union, filtered]);
  });

  it('rejects negative and fractional nth indices', () => {
    const source = testIdQuery('card', undefined, undefined);
    expect(() => indexExpression(source, -1)).toThrow(/nonnegative/);
    expect(() => indexExpression(source, 1.5)).toThrow(/nonnegative/);
    expect(indexExpression(source, 0)).toMatchObject({ kind: 'index', index: 0 });
  });

  it('describes a regexp test-id query', () => {
    expect(describeExpression(testIdQuery(/^total-/i, undefined, undefined))).toBe('getByTestId(/^total-/i)');
  });

  it('hints only a string test id, never a pattern source read as an id', () => {
    expect(expressionHints(testIdQuery('card', undefined, undefined))).toEqual({ testId: 'card' });
    expect(expressionHints(testIdQuery(/^row-\d+$/, undefined, undefined))).toEqual({});
  });

  it('describeExpression renders a readable chain', () => {
    const expression = indexExpression(
      filterExpression(roleQuery('listitem', undefined, undefined), { hasText: 'Pro' }),
      'first',
    );
    expect(describeExpression(expression)).toBe(
      'getByRole("listitem").filter({ hasText: "Pro" }).first()',
    );
  });

  it('describeExpression renders a scoped custom node after its scope', () => {
    const scope = roleQuery('row', { name: 'Ada' }, undefined);
    expect(describeExpression({ kind: 'custom', type: 'css', value: 'td.price', scope })).toBe(
      'getByRole("row", name: "Ada") >> custom("css", "td.price")',
    );
  });

  it('describeExpression renders a browser engine\'s selector and frame nodes as the calls that made them', () => {
    const scope = roleQuery('row', { name: 'Ada' }, undefined);
    expect(describeExpression({ kind: 'custom', type: 'selector', value: '#save', scope })).toBe('getByRole("row", name: "Ada") >> locator("#save")');
    const inner = roleQuery('button', { name: 'Pay' }, undefined);
    expect(describeExpression({ kind: 'custom', type: 'frame', value: 'iframe#checkout', source: inner })).toBe('frameLocator("iframe#checkout") >> getByRole("button", name: "Pay")');
    // A value of another shape stays a custom node.
    expect(describeExpression({ kind: 'custom', type: 'selector', value: { css: 'a' } })).toBe('custom("selector", {"css":"a"})');
  });

  it('describeExpression redacts each string of a custom value before JSON escapes it', () => {
    const secrets = ['pa"ss\\word-1234', 'line\nbreak-secret-5678', 'tab\tsecret\u0001-9012'] as const;
    setErrorRedactor((text) => secrets.reduce((redacted, secret) => redacted.replaceAll(secret, '[REDACTED]'), text));
    try {
      const shown = describeExpression({ kind: 'custom', type: 'selector', value: { css: secrets[0], nested: [secrets[1], { [secrets[2]]: 1 }] } });
      expect(shown).toBe('custom("selector", {"css":"[REDACTED]","nested":["[REDACTED]",{"[REDACTED]":1}]})');
      // A string value escapes too: `locator()` shows it redacted.
      expect(describeExpression({ kind: 'custom', type: 'selector', value: `#${secrets[0]}` })).toBe('locator("#[REDACTED]")');
    } finally {
      setErrorRedactor(undefined);
    }
  });

  it('describeExpression shows a custom value JSON cannot hold without throwing', () => {
    const shown = (value: unknown): string => describeExpression({ kind: 'custom', type: 'thing', value } as LocatorExpression);
    const cycle: Record<string, unknown> = { name: 'a' };
    cycle['self'] = cycle;
    expect(shown(cycle)).toBe('custom("thing", {"name":"a","self":"[Circular]"})');
    expect(shown({ id: 10n })).toBe('custom("thing", {"id":"10n"})');
    expect(shown(10n)).toBe('custom("thing", "10n")');
    // A toJSON that hands back a fresh object each time never ends on its own.
    const endless = (): object => ({ toJSON: endless });
    expect(shown(endless())).toContain('"[Nested]"');
    expect(shown({ toJSON: () => { throw new Error('no'); } })).toBe('custom("thing", "[Unreadable]")');
    expect(shown({ get broken() { throw new Error('no'); } })).toBe('custom("thing", "[Unreadable]")');
    let deep: unknown = 'bottom';
    for (let level = 0; level < 10_000; level += 1) deep = [deep];
    expect(shown(deep)).toContain('"[Nested]"');
  });

  it('describeExpression redacts a custom value before it cuts it short, so no part of a secret shows', () => {
    const secret = `tok_${'s'.repeat(40)}`;
    setErrorRedactor((text) => text.replaceAll(secret, '[REDACTED:token]'));
    try {
      // The secret straddles the cut: cut first, its head would no longer match the redactor.
      const value = `${'a'.repeat(180)}${secret}${'b'.repeat(100)}`;
      const shown = describeExpression({ kind: 'custom', type: 'selector', value });
      expect(shown).toContain('[REDACTED:token]');
      expect(shown).not.toContain('tok_');
    } finally {
      setErrorRedactor(undefined);
    }
  });

  it('describeExpression renders a has filter with the inner locator, after hasText when both are set', () => {
    const inner = roleQuery('button', { name: 'Remove' }, undefined);
    const source = roleQuery('listitem', undefined, undefined);
    expect(describeExpression(filterExpression(source, { has: inner }))).toBe(
      'getByRole("listitem").filter({ has: getByRole("button", name: "Remove") })',
    );
    expect(describeExpression(filterExpression(source, { hasText: 'Pro', has: inner }))).toBe(
      'getByRole("listitem").filter({ hasText: "Pro", has: getByRole("button", name: "Remove") })',
    );
  });

  it('describeExpression renders a hasNot filter with the inner locator, after has when both are set', () => {
    const inner = roleQuery('button', { name: 'Remove' }, undefined);
    const source = roleQuery('listitem', undefined, undefined);
    expect(describeExpression(filterExpression(source, { hasNot: inner }))).toBe(
      'getByRole("listitem").filter({ hasNot: getByRole("button", name: "Remove") })',
    );
    expect(describeExpression(filterExpression(source, { hasText: 'Pro', has: inner, hasNot: inner }))).toBe(
      'getByRole("listitem").filter({ hasText: "Pro", has: getByRole("button", name: "Remove"), hasNot: getByRole("button", name: "Remove") })',
    );
  });
});
