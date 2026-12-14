/**
 * What a locator finds in a window, where the web engines' own locators
 * decide the answer: on real pages in an Electron window.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import type { LocatorExpression, SemanticNode, TextPattern } from '@e2e-dev/core/engine';
import { DevTools } from '../../src/devtools.ts';
import { locateIn, selectorExpression } from '../../src/locate.ts';
import { ROOT_ID, Windows, type AppWindow } from '../../src/windows.ts';
import { openTestWindow, type TestWindow } from './test-window.ts';

const devtools = new DevTools();
const windows = new Windows();
let opened: TestWindow;
let window: AppWindow;

beforeAll(async () => {
  opened = await openTestWindow();
  window = windows.add(opened.page)!;
});

afterAll(async () => {
  await opened.close();
});

const text = (value: string): { readonly kind: 'string'; readonly value: string; readonly exact: true } => ({ kind: 'string', value, exact: true });
const role = (value: string, name?: string): LocatorExpression => ({ kind: 'query', query: { kind: 'role', value: text(value), ...(name === undefined ? {} : { name: text(name) }) } });
const css = (selector: string): LocatorExpression => selectorExpression(selector);

async function locate(expression: LocatorExpression): Promise<readonly SemanticNode[]> {
  return (await locateIn(devtools, window, expression, { testIdAttribute: 'data-testid' })).nodes;
}

describe('candidate reads', () => {
  it.each(['testId', 'placeholder', 'label'] as const)('finds a field by %s beside a form with a control named hasAttribute', async (kind) => {
    await opened.setContent(`
      <form><input name="hasAttribute"></form>
      <canvas><form><input name="hasAttribute"></form></canvas>
      <label>Search<input data-testid="Search" placeholder="Search"></label>
    `);
    expect(await locate({ kind: 'query', query: { kind, value: text('Search') } })).toMatchObject([{ role: 'textbox', name: 'Search' }]);
  });

  it.each(['testId', 'text'] as const)('finds an exact %s match past form controls named getAttribute and matches', async (kind) => {
    await opened.setContent(`
      <form><input name="getAttribute"><input name="matches"></form>
      <button data-testid="Save">Save</button>
    `);
    expect(await locate({ kind: 'query', query: { kind, value: text('Save') } })).toMatchObject([{ role: 'button', name: 'Save' }]);
  });

  it('walks past a form with a control named hasAttribute in unread canvas content', async () => {
    await opened.setContent('<div hidden><canvas><form><input name="hasAttribute"></form></canvas></div><button>Save</button>');
    expect(await locate({ kind: 'query', query: { kind: 'text', value: text('Save') } })).toMatchObject([{ role: 'button' }]);
  });

  it('reads a button beside a visible form with a control named hasAttribute', async () => {
    await opened.setContent('<form><input name="hasAttribute"></form><button>Save</button>');
    expect((await locateIn(devtools, window, role('button'), { testIdAttribute: 'data-testid' }, true)).nodes).toMatchObject([{ name: 'Save' }]);
  });

  it('counts skipped elements only when the locator limits the whole document', async () => {
    await opened.setContent('<button>First</button><div aria-hidden="true"><div></div></div><button>Last</button>');
    const read = (countSkipped: boolean) => devtools.read(window.page, {
      testIdAttribute: 'data-testid',
      secureFieldSelector: SECURE_FIELD_SELECTOR,
      mode: { kind: 'all', filter: { kind: 'role', role: 'button' }, countSkipped, idSeed: window.page.reserveIds(4), maxNodes: 4 },
    }, []);
    expect(await read(true)).toMatchObject({ nodes: [{ role: null }, { name: 'First' }], truncated: true });
    expect(await read(false)).toMatchObject({ nodes: [{ role: null }, { name: 'First' }, { name: 'Last' }], truncated: false });
  });

  it('keeps the innermost exact text match across skipped ancestors and normalizes test ids', async () => {
    await opened.setContent('<div><section><span data-testid="two  words">Two&nbsp;words</span></section></div>');
    const byText = await locate({ kind: 'query', query: { kind: 'text', value: text('Two words') } });
    const byId = await locate({ kind: 'query', query: { kind: 'testId', value: text(' two words ') } });
    expect(byText).toHaveLength(1);
    expect(byText[0]?.testId).toBe('two  words');
    expect(byId[0]?.ref).toEqual(byText[0]?.ref);
  });

  it('reuses ids across queries but gives a replacement a fresh id and reads its current state', async () => {
    await opened.setContent('<button data-testid="action">Save</button>');
    const [save] = await locate(role('button'));
    const byId: LocatorExpression = { kind: 'query', query: { kind: 'testId', value: text('action') } };
    expect((await locate(byId))[0]?.ref).toEqual(save?.ref);
    await opened.inPage(() => {
      document.querySelector('button')!.outerHTML = '<button data-testid="action" disabled>Saving</button>';
    });
    const [saving] = await locate(byId);
    expect(saving).toMatchObject({ name: 'Saving', states: { disabled: true } });
    expect(saving?.ref.id).not.toBe(save?.ref.id);
    expect(await locate(role('button', 'Save'))).toEqual([]);
  });
});

describe('a role query', () => {
  it('leaves out a control under aria-hidden, which a selector and a text query still find, shown', async () => {
    await opened.setContent(`<div aria-hidden="true"><button id="copy">Save</button></div><button>Save</button><div aria-hidden="TRUE"><span id="host"></span></div>`);
    await opened.inPage(() => {
      document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = '<button>Inner</button>';
    });
    expect(await locate(role('button', 'Save'))).toHaveLength(1);
    expect(await locate(role('button', 'Inner'))).toHaveLength(0);
    expect(await locate({ kind: 'query', query: { kind: 'text', value: text('Save') } })).toHaveLength(2);
    // It paints, so it is visible: only the accessibility tree leaves it out.
    expect((await locate(css('#copy'))).map((node) => [node.role, node.states?.hidden])).toEqual([['button', undefined]]);
    // Scoped to the hidden subtree, a role query still finds nothing.
    expect(await locate({ ...role('button'), scope: css('[aria-hidden="true"]') } as LocatorExpression)).toHaveLength(0);
  });

  it('leaves out a control a slot draws under aria-hidden in the shadow tree', async () => {
    await opened.setContent(`<div id="host"><button>Slotted</button></div><button>Outside</button>`);
    await opened.inPage(() => {
      document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = '<div aria-hidden="true"><slot></slot></div>';
    });
    expect((await locate(role('button'))).map((node) => node.name)).toEqual(['Outside']);
    expect((await locate(css('button'))).map((node) => node.name)).toEqual(['Slotted', 'Outside']);
  });

  it('finds the controls of a form that has one named children', async () => {
    await opened.setContent(`<form><input name="children"><button>Submit</button></form>`);
    expect(await locate(role('button', 'Submit'))).toHaveLength(1);
  });

  it('matches a level only where the element states one', async () => {
    await opened.setContent(`<div role="heading">Bare</div><div role="heading" aria-level="2">Stated</div><h2>Tag</h2>`);
    const level2: LocatorExpression = { kind: 'query', query: { kind: 'role', value: text('heading'), level: 2 } };
    expect((await locate(level2)).map((node) => node.name)).toEqual(['Stated', 'Tag']);
  });

  it('answers in the order a selector does around a shadow host', async () => {
    await opened.setContent(`<div id="host"><button>light</button></div><button>after</button>`);
    await opened.inPage(() => {
      document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot><button>shadow</button>';
    });
    const names = ['light', 'shadow', 'after'];
    expect((await locate(role('button'))).map((node) => node.name)).toEqual(names);
    expect((await locate(css('button'))).map((node) => node.name)).toEqual(names);
  });

  it('finds a checkbox its label draws, and not one a display: none ancestor hides', async () => {
    const box = 'style="position:absolute;width:0;height:0;margin:0;border:0;padding:0"';
    await opened.setContent(`
      <label for="drawn">Drawn</label><input type="checkbox" id="drawn" ${box}>
      <label for="gone">Gone</label><div style="display:none"><input type="checkbox" id="gone" ${box}></div>
      <label for="unlisted">Unlisted</label><div hidden><span><input type="checkbox" id="unlisted" ${box}></span></div>`);
    expect((await locate(role('checkbox'))).map((node) => node.name)).toEqual(['Drawn']);
    expect((await locate(css('#gone, #unlisted'))).map((node) => node.states?.hidden)).toEqual([true, true]);
  });
});

describe('a label query', () => {
  const label = (value: TextPattern): LocatorExpression => ({ kind: 'query', query: { kind: 'label', value } });

  it('matches a labelled element and skips a button named by its own text', async () => {
    await opened.setContent(`<button>Contacts</button><div role="tab" aria-label="Contacts">C</div>`);
    expect((await locate(label(text('Contacts')))).map((node) => node.role)).toEqual(['tab']);
  });

  it('matches a control by exact, substring, and regex label queries', async () => {
    await opened.setContent(`<label for="email">Work   email</label><input id="email"><button>Work email</button>`);
    const field = [['textbox', 'Work email']];
    expect((await locate(label(text('Work email')))).map((node) => [node.role, node.name])).toEqual(field);
    expect((await locate(label({ kind: 'string', value: 'work', exact: false }))).map((node) => [node.role, node.name])).toEqual(field);
    expect((await locate(label({ kind: 'regexp', source: '^Work\\s+email$', flags: '' }))).map((node) => [node.role, node.name])).toEqual(field);
    expect(await locate(label(text('Work')))).toHaveLength(0);
  });

  it('matches a control labelled by aria-labelledby or by a label around it', async () => {
    await opened.setContent(`
      <span id="billing">Billing address</span><input aria-labelledby="billing"><button>Billing address</button>
      <label>Phone <input></label><button>Phone</button>`);
    for (const name of ['Billing address', 'Phone']) {
      expect((await locate(label(text(name)))).map((node) => [node.role, node.name])).toEqual([['textbox', name]]);
    }
  });

  it('skips elements named only by a placeholder, title, alt text, or fieldset legend', async () => {
    await opened.setContent(`
      <input placeholder="Search">
      <input title="Coupon code">
      <img alt="Company logo" width="10" height="10">
      <fieldset><legend>Shipping</legend><input></fieldset>`);
    for (const [kind, name] of [['textbox', 'Search'], ['textbox', 'Coupon code'], ['image', 'Company logo'], ['group', 'Shipping']] as const) {
      expect(await locate(role(kind, name))).toHaveLength(1);
      expect(await locate(label(text(name)))).toHaveLength(0);
    }
  });
});

describe('a selector', () => {
  it('finds an element the reader does not read: the head\'s, a column, a canvas\'s fallback content', async () => {
    await opened.setContent(`<html><head><title>Invoices</title><meta name="theme-color" content="#123456"></head><body>
      <table><colgroup><col data-testid="amount"></colgroup><tr><td>1</td></tr></table>
      <canvas><button id="fallback">Redraw</button></canvas></body></html>`);
    expect((await locate(css('head > title'))).map((node) => node.text)).toEqual(['Invoices']);
    expect((await locate(css('meta[name="theme-color"]'))).map((node) => node.attributes?.['content'])).toEqual(['#123456']);
    expect(await locate({ kind: 'query', query: { kind: 'testId', value: text('amount') } })).toHaveLength(1);
    expect((await locate(css('#fallback'))).map((node) => node.name)).toEqual(['Redraw']);
    // Only what a locator asks for is listed: the title's text is no match for a text query of its own.
    expect(await locate({ kind: 'query', query: { kind: 'text', value: text('Invoices') } })).toHaveLength(0);
  });

  it('answers the document\'s element as a node its operations take', async () => {
    await opened.setContent(`<html><body><p>Text</p></body></html>`);
    const [html] = await locate(css('html'));
    expect(html?.ref.id).not.toBe(ROOT_ID);
    const { node } = windows.bind(html!.ref);
    const backend = await devtools.backendNodeOf(window.page, node);
    expect((await devtools.callOn(window.page, backend, 'viewportIntersection')).ratio).toBeGreaterThan(0);
  });
});

describe('the screen a locator hands the trace', () => {
  it('keeps the complete observation when a name narrows the locator to one checkbox', async () => {
    await opened.setContent('<input type="checkbox" aria-label="Other"><input type="checkbox" value="token" aria-label="Save draft"><input type="password" value="secret">');
    const { nodes, screen } = await locateIn(devtools, window, role('checkbox', ' Save  draft '), { testIdAttribute: 'data-testid' }, true);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ value: 'token', states: { checked: false } });
    const tree = screen?.root.children ?? [];
    expect(tree.map((node) => node.name)).toContain('Other');
    expect(tree.find((node) => node.ref.id === nodes[0]?.ref.id)).toMatchObject({ name: 'Save draft', states: { checked: false } });
    expect(tree.some((node) => node.states?.secure)).toBe(true);
    expect(JSON.stringify(tree)).not.toMatch(/token|secret/);
  });

  it('is the observation: links by origin and path, and nothing hidden', async () => {
    await opened.setContent(`<a href="https://example.com/confirm?code=SECRET#part">Confirm</a><p style="display:none">Unseen</p>`);
    const expression = css('a');
    const { nodes, screen } = await locateIn(devtools, window, expression, { testIdAttribute: 'data-testid' }, true);
    // The locator itself reads the attribute whole, as `toHaveAttribute` needs it.
    expect(nodes[0]?.attributes?.['href']).toBe('https://example.com/confirm?code=SECRET#part');
    expect(screen?.root.ref.id).toBe(ROOT_ID);
    const shown = JSON.stringify(screen?.root);
    expect(shown).toContain('https://example.com/confirm');
    expect(shown).not.toContain('SECRET');
    expect(shown).not.toContain('Unseen');
    // The same element under the same id, so a trace's screens line up with what a step acted on.
    const link = screen?.root.children?.find((child) => child.role === 'link');
    expect(link?.ref.id).toBe(nodes[0]?.ref.id);
    expect((await locateIn(devtools, window, expression, { testIdAttribute: 'data-testid' })).screen).toBeUndefined();
  });
});
