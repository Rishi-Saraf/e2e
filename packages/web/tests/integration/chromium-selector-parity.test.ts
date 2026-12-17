/**
 * Playwright selector and role-query parity regressions for Chromium CDP:
 * raw role= accname/disabled/shadow/optgroup/include-hidden rules, text/regex
 * suppression, intermediate `*` captures, empty-prefix suffix validation,
 * shorthand quote preservation, uppercase pseudo-classes, form `ownerDocument`
 * shadowing, and fallback ARIA role lists in `check()`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression } from '@e2e-dev/core/engine';
import { appAt, call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';

const op = call({ timeoutMs: 15_000 });

const byRole = (role: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: {
    kind: 'role',
    value: { kind: 'string', value: role, exact: true },
    ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
  },
});

const rawSelector = (value: string): LocatorExpression => ({ kind: 'custom', type: 'selector', value });

describe('Chromium CDP selector and role-query parity', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;

  beforeAll(async () => {
    ({ worker } = await startWorker({}, { app: appAt(undefined) }));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  const rawIds = async (selector: string): Promise<(string | undefined)[]> =>
    (await handle.locate(rawSelector(selector), op)).map((node) => node.testId);

  it('ignores unsupported disabled attributes on non-native elements in raw role= selectors', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <button disabled data-testid="native">Native</button>
      <div role="button" disabled data-testid="custom">Custom</div>
      <div aria-disabled="true"><button data-testid="desc">Desc</button></div>
    `);
    expect(await rawIds('role=button[disabled=true]')).toEqual(['native', 'desc']);
    expect(await rawIds('role=button[disabled=false]')).toEqual(['custom']);
  });

  it('keeps anchored regex text matches when only a non-immediate descendant matches', async () => {
    const tab = await testPage(handle);
    await tab.setContent('<button data-testid="outer">Save <span>or <b data-testid="deep">Save</b> as</span></button>');
    expect(await rawIds('button:text-matches("^Save")')).toEqual(['outer']);
    expect(await rawIds('text=/^Save/')).toEqual(['outer', 'deep']);
  });

  it('does not match shadow hosts for light-DOM text selectors whose text lives in open shadow DOM', async () => {
    const tab = await testPage(handle);
    await tab.setContent('<div id="host" data-testid="host"></div>');
    await tab.evaluate(() => {
      document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="inner">ShadowButton</button>';
    });
    expect(await rawIds('text:light=ShadowButton')).toEqual([]);
    expect(await rawIds('css:light=div:text("ShadowButton")')).toEqual([]);
    expect(await rawIds('text=ShadowButton')).toEqual(['inner']);
  });

  it('refuses intermediate * capture modifiers before the last part to match web() across all browsers', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <section id="s">
        <article data-testid="a1"><span>Hello</span></article>
      </section>
    `);
    await expect(handle.locate(rawSelector('*css=article >> text=Hello'), op)).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
      message: expect.stringContaining('a selector that captures with * (*css=article >> text=Hello) is not supported'),
    });
    expect(await rawIds('#s >> *css=article')).toEqual(['a1']);
  });

  it('aligns raw role= accname, shadow, optgroup, include-hidden, block separators, placeholder types, descendant exclusions, and option disabled state', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <x-box id="shadow-btn" role="button" data-testid="shadow-btn">Fallback</x-box>
      <select><optgroup hidden label="Hidden"><option data-testid="opt-hidden">One</option></optgroup><option data-testid="opt-vis">Two</option></select>
      <div role="button" data-testid="status-btn">Inbox <span role="status" aria-labelledby="counter">3</span></div><span id="counter">Unread</span>
      <button data-testid="inc-hidden"><span aria-hidden="true">Help</span> FAQ</button>
      <div role="button" data-testid="empty-block">Alpha<div></div>Beta</div>
      <input type="text" placeholder="Hello" data-testid="ph-text">
      <input type="date" placeholder="Hello" data-testid="ph-date">
      <input type="color" placeholder="Hello" data-testid="ph-color">
      <strong title="Label" data-testid="prohibited-strong">Word</strong>
      <p aria-label="Label" data-testid="prohibited-p">Para</p>
      <button data-testid="note-btn">Inbox <span role="note">3</span></button>
      <button data-testid="tablist-btn">Inbox <span role="tablist">3</span></button>
      <button data-testid="math-btn">Inbox <math><mi>3</mi></math></button>
      <div role="button" data-testid="fig-aria-btn">Open <figure aria-label="Photo"><figcaption>Caption</figcaption></figure></div>
      <div role="button" aria-owns="owned-fig" data-testid="fig-owns-btn">Open <figure id="owned-fig" aria-label="Snap"></figure></div>
      <select disabled><option data-testid="opt-enabled">Berlin</option><option disabled data-testid="opt-disabled">Paris</option></select>
    `);
    await tab.evaluate(() => {
      document.getElementById('shadow-btn')!.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow</span>';
    });
    expect(await rawIds('role=button[name="Shadow"]')).toEqual(['shadow-btn']);
    expect(await rawIds('role=button[name="FallbackShadow"]')).toEqual([]);
    expect(await rawIds('role=option')).toEqual(['opt-vis', 'opt-enabled', 'opt-disabled']);
    expect(await rawIds('role=button[name="Inbox Unread"]')).toEqual(['status-btn']);
    expect(await rawIds('role=button[include-hidden=true][name="Help FAQ"]')).toEqual(['inc-hidden']);
    expect(await rawIds('role=button[name="Alpha Beta"]')).toEqual(['empty-block']);
    expect(await rawIds('role=button[name="AlphaBeta"]')).toEqual([]);
    expect(await rawIds('role=textbox[name="Hello"]')).toEqual(['ph-text']);
    expect(await rawIds('role=strong[name="Label"]')).toEqual([]);
    expect(await rawIds('role=paragraph[name="Label"]')).toEqual([]);
    expect(await rawIds('role=button[name="Inbox"]')).toEqual(['note-btn', 'tablist-btn', 'math-btn']);
    expect(await rawIds('role=button[name="Inbox 3"]')).toEqual([]);
    expect(await rawIds('role=button[name="Open Photo"]')).toEqual(['fig-aria-btn']);
    expect(await rawIds('role=button[name="Open Snap"]')).toEqual(['fig-owns-btn']);
    expect(await rawIds('role=option[name="Berlin"][disabled=false]')).toEqual(['opt-enabled']);
    expect(await rawIds('role=option[name="Paris"][disabled=true]')).toEqual(['opt-disabled']);
  });

  it('validates selector chain suffixes after empty prefixes, preserves shorthand quotes, and accepts uppercase pseudo-classes', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <article data-testid="art">First</article>
      <button id='"ok"' data-testid="quoted">Yes</button>
      <button id="ok" data-testid="plain">OK</button>
    `);
    await expect(handle.locate(rawSelector('#absent >> css=div['), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('#absent >> xpath=///['), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    expect(await rawIds('id="ok"')).toEqual(['quoted']);
    expect(await rawIds('id=ok')).toEqual(['plain']);
    expect(await rawIds('article:VISIBLE')).toEqual(['art']);
    expect(await rawIds('article:HAS-TEXT("First")')).toEqual(['art']);
  });

  it('handles form controls named ownerDocument during text queries and fallback ARIA role lists in check()', async () => {
    const tab = await testPage(handle);
    await tab.setContent(`
      <form id="empty-shadow-form"></form><input form="empty-shadow-form" name="ownerDocument">
      <form><input name="ownerDocument"><button data-testid="save">Save</button></form>
      <div id="cb" role="toggle checkbox" aria-checked="false" tabindex="0">Subscribe</div>
      <div id="btn" role="button checkbox" aria-checked="false" tabindex="0">NotCheckbox</div>
    `);
    await tab.evaluate(() => {
      document.getElementById('cb')!.addEventListener('click', (event) => {
        const el = event.currentTarget as HTMLElement;
        el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      });
    });
    const found = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Save', exact: true } } }, op);
    expect(found.map((node) => node.testId)).toEqual(['save']);
    expect(await rawIds('#empty-shadow-form >> form:has(button)')).toEqual([]);

    const [cb] = await handle.locate(byRole('checkbox', 'Subscribe'), op);
    await handle.perform(cb!.ref, { kind: 'check' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('true');
    await handle.perform(cb!.ref, { kind: 'uncheck' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('false');

    const [btn] = await handle.locate(rawSelector('#btn'), op);
    await expect(handle.perform(btn!.ref, { kind: 'check' }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});
