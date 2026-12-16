/**
 * Adapted from microsoft/playwright tests/page/locator-convenience.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: the `page.<read>(selector)` twins of
 * each locator read are locator reads, a `:text("...")` selector is
 * `getByText`, and an element's own `evaluate` is a page `evaluate`.
 *
 * Not ported:
 * - should have a nice preview: locator string previews and `evaluateHandle`.
 * - innerHTML should work: e2e has no innerHTML.
 * - innerText should work: e2e has no innerText.
 * - innerText should throw: same.
 * - innerText should produce log: same.
 * - isEditable should work: e2e has no isEditable.
 * - allInnerTexts should work: e2e has no allInnerTexts.
 * - should return page: e2e locators have no page().
 * - description should return null for locator without description: e2e has no describe().
 * - description should return description for locator with simple description: same.
 * - description should return description with special characters: same.
 * - description should return description for chained locators: same.
 * - description should return description for locator with multiple describe calls: same.
 * - toString() returns formatted locator: e2e locators have no Playwright toString().
 * - toString() prefers description: same.
 * - textContent should work: `textContent()` reads rendered text with whitespace normalized on purpose, where Playwright keeps the raw text.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test.describe('locator convenience', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('getAttribute should work', async ({ screen }) => {
    await screen.navigate('/dom.html');
    const locator = screen.locator('#outer');
    expect(await locator.getAttribute('name')).toBe('value');
    expect(await locator.getAttribute('foo')).toBe(null);
  });

  test('inputValue should work', async ({ screen }) => {
    await screen.navigate('/dom.html');

    await screen.locator('#select').selectOption({ value: 'foo' });
    expect(await screen.locator('#select').inputValue()).toBe('foo');

    await screen.locator('#textarea').fill('text value');
    expect(await screen.locator('#textarea').inputValue()).toBe('text value');

    await screen.locator('#input').fill('input value');
    expect(await screen.locator('#input').inputValue()).toBe('input value');

    const error = await screen.locator('#inner').inputValue().catch((e: unknown) => e);
    expect(error).toEqual(expect.any(Error));
  });

  test('isEnabled and isDisabled should work', async ({ screen }) => {
    await screen.navigate(content(`
      <button disabled>button1</button>
      <button>button2</button>
      <div>div</div>
    `));
    const div = screen.locator('div');
    expect(await div.isEnabled()).toBe(true);
    expect(await div.isDisabled()).toBe(false);
    const button1 = screen.getByText('button1', { exact: false });
    expect(await button1.isEnabled()).toBe(false);
    expect(await button1.isDisabled()).toBe(true);
    const button2 = screen.getByText('button2', { exact: false });
    expect(await button2.isEnabled()).toBe(true);
    expect(await button2.isDisabled()).toBe(false);
  });

  test('isChecked should work', async ({ screen }) => {
    await screen.navigate(content(`<input type='checkbox' checked><div>Not a checkbox</div>`));
    const element = screen.locator('input');
    expect(await element.isChecked()).toBe(true);
    await screen.evaluate("() => { document.querySelector('input').checked = false; }");
    expect(await element.isChecked()).toBe(false);
    const error = await screen.locator('div').isChecked().catch((e: unknown) => e);
    expect(error).toEqual(expect.any(Error));
  });

  test('isChecked should work for indeterminate input', async ({ screen }) => {
    await screen.navigate(content(`<input type="checkbox" checked>`));
    await screen.evaluate("() => { document.querySelector('input').indeterminate = true; }");

    expect(await screen.locator('input').isChecked()).toBe(true);
    await expect(screen.locator('input')).toBeChecked();

    await screen.locator('input').uncheck();

    expect(await screen.locator('input').isChecked()).toBe(false);
    await expect(screen.locator('input')).not.toBeChecked();
  });

  test('allTextContents should work', async ({ screen }) => {
    await screen.navigate(content(`<div>A</div><div>B</div><div>C</div>`));
    expect(await screen.locator('div').allTextContents()).toEqual(['A', 'B', 'C']);
  });
});
