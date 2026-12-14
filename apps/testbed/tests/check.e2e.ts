/**
 * Adapted from microsoft/playwright tests/page/page-check.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.check(selector)` is a locator check.
 */

/*
 * Not ported:
 * - should check the label with position: `check` takes no `position`.
 * - trial run should not check: no `trial` option.
 * - trial run should not uncheck: no `trial` option.
 * - should check the box using setChecked: no `setChecked`.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test.describe('page check', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should check the box', async ({ screen, context }) => {
    await context.goto(content("<input id='checkbox' type='checkbox'></input>"));
    await screen.locator('input').check();
    expect(await context.evaluate('() => window.checkbox.checked')).toBe(true);
  });

  test('should not check the checked box', async ({ screen, context }) => {
    await context.goto(content("<input id='checkbox' type='checkbox' checked></input>"));
    await screen.locator('input').check();
    expect(await context.evaluate('() => window.checkbox.checked')).toBe(true);
  });

  test('should uncheck the box', async ({ screen, context }) => {
    await context.goto(content("<input id='checkbox' type='checkbox' checked></input>"));
    await screen.locator('input').uncheck();
    expect(await context.evaluate('() => window.checkbox.checked')).toBe(false);
  });

  test('should not uncheck the unchecked box', async ({ screen, context }) => {
    await context.goto(content("<input id='checkbox' type='checkbox'></input>"));
    await screen.locator('input').uncheck();
    expect(await context.evaluate('() => window.checkbox.checked')).toBe(false);
  });

  test('should check radio', async ({ screen, context }) => {
    await context.goto(content(`
      <input type='radio'>one</input>
      <input id='two' type='radio'>two</input>
      <input type='radio'>three</input>`));
    await screen.locator('#two').check();
    expect(await context.evaluate('() => window.two.checked')).toBe(true);
  });

  test('should check radio by aria role', async ({ screen, context }) => {
    await context.goto(content(`<div role='radio' id='checkbox'>CHECKBOX</div>
      <script>
        checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'true'));
      </script>`));
    await screen.locator('div').check();
    expect(await context.evaluate("() => window.checkbox.getAttribute('aria-checked')")).toBe('true');
  });

  test('should uncheck radio by aria role', async ({ screen, context }) => {
    await context.goto(content(`<div role='radio' id='checkbox' aria-checked="true">CHECKBOX</div>
      <script>
        checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'false'));
      </script>`));
    await screen.locator('div').uncheck();
    expect(await context.evaluate("() => window.checkbox.getAttribute('aria-checked')")).toBe('false');
  });

  test('should check the box by aria role', async ({ screen, context }) => {
    for (const role of ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']) {
      await context.goto(content(`<div role='${role}' id='checkbox'>CHECKBOX</div>
        <script>
          checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'true'));
        </script>`));
      await screen.locator('div').check();
      expect(await context.evaluate("() => window.checkbox.getAttribute('aria-checked')")).toBe('true');
    }
  });

  test('should uncheck the box by aria role', async ({ screen, context }) => {
    for (const role of ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']) {
      await context.goto(content(`<div role='${role}' id='checkbox' aria-checked="true">CHECKBOX</div>
        <script>
          checkbox.addEventListener('click', () => checkbox.setAttribute('aria-checked', 'false'));
        </script>`));
      await screen.locator('div').uncheck();
      expect(await context.evaluate("() => window.checkbox.getAttribute('aria-checked')")).toBe('false');
    }
  });

  test('should throw when not a checkbox', async ({ screen, context }) => {
    await context.goto(content('<div>Check me</div>'));
    const error = await screen.locator('div').check().catch((caught: Error) => caught);
    expect((error as Error).message).toContain('Not a checkbox or radio button');
  });

  test('should throw when not a checkbox 2', async ({ screen, context }) => {
    await context.goto(content('<div role=button>Check me</div>'));
    const error = await screen.locator('div').check().catch((caught: Error) => caught);
    expect((error as Error).message).toContain('Not a checkbox or radio button');
  });

  test('should check the box inside a button', async ({ screen, context }) => {
    await context.goto(content("<div role='button'><input type='checkbox'></div>"));
    await screen.locator('input').check();
    expect(await context.evaluate("() => document.querySelector('input').checked")).toBe(true);
    expect(await screen.locator('input').isChecked()).toBe(true);
  });

  test('should throw when trying to uncheck radio button', async ({ screen, context }) => {
    await context.goto(content("<input type='radio' name='test' checked id='radio'>"));
    const error = await screen.locator('#radio').uncheck().catch((caught: Error) => caught);
    expect((error as Error).message).toContain('uncheck cannot clear a radio button');
  });

  test('check reaches a visually hidden checkbox whose label is far below the fold', async ({ screen, context }) => {
    await context.goto(content(`
      <style>input { position: absolute; top: 0; left: 0; width: 0; height: 0; margin: 0; opacity: 0; }</style>
      <input id=box type=checkbox>
      <div style="height: 6000px"></div>
      <label for=box>Agree</label>
      <div style="height: 1000px"></div>
    `));
    await screen.locator('#box').check();
    expect(await context.evaluate('document.querySelector("#box").checked')).toBe(true);
  });
});
