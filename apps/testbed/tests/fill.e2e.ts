/**
 * Adapted from microsoft/playwright tests/page/page-fill.spec.ts at v1.65.0.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.fill(selector, value)` is a locator fill.
 */

/*
 * Not ported:
 * - should throw if passed a non-string value: asserts Playwright's protocol validator message for a number; `fill` is typed to strings.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

/** Five pairs of animation frames, Playwright's `rafraf(page, 5)`, so a pending fill has had its chance. */
const giveItAChanceToFill = '() => new Promise((resolve) => { let frames = 0; const step = () => (++frames === 10 ? setTimeout(resolve, 0) : requestAnimationFrame(step)); requestAnimationFrame(step); })';

test.describe('page fill', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should fill textarea', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('textarea').fill('some value');
    expect(await screen.evaluate('result')).toBe('some value');
  });

  test('should fill input', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('input').fill('some value');
    expect(await screen.evaluate('result')).toBe('some value');
  });

  test('should throw on unsupported inputs', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    for (const type of ['button', 'checkbox', 'file', 'image', 'radio', 'reset', 'submit']) {
      await screen.evaluate("(type) => document.querySelector('input').setAttribute('type', type)", type);
      const error = await screen.locator('input').fill('').catch((caught: Error) => caught);
      expect((error as Error).message).toContain(`Input of type "${type}" cannot be filled`);
    }
  });

  test('should fill different input types', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    for (const type of ['password', 'search', 'tel', 'text', 'url', 'invalid-type']) {
      await screen.evaluate("(type) => document.querySelector('input').setAttribute('type', type)", type);
      await screen.locator('input').fill('text ' + type);
      expect(await screen.evaluate('result')).toBe('text ' + type);
    }
  });

  test('should fill range input', async ({ screen }) => {
    await screen.navigate(content('<input type=range min=0 max=100 value=50>'));
    await screen.locator('input').fill('42');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('42');
  });

  test('should fill color input', async ({ screen }) => {
    await screen.navigate(content('<input type=color value="#e66465">'));
    await screen.locator('input').fill('#aaaaaa');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('#aaaaaa');
  });

  test('should fill color input case insensitive', async ({ screen }) => {
    await screen.navigate(content('<input type=color value="#e66465">'));
    await screen.locator('input').fill('#AbCd00');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('#abcd00');
  });

  test('should fill date input after clicking', async ({ screen }) => {
    await screen.navigate(content('<input type=date>'));
    await screen.locator('input').tap();
    await screen.locator('input').fill('2020-03-02');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('2020-03-02');
  });

  for (const [type, value] of Object.entries({
    'color': '#aaaaaa',
    'date': '2020-03-02',
    'time': '13:15',
    'datetime-local': '2020-03-02T13:15:30',
    'month': '2020-03',
    'range': '42',
    'week': '2020-W50',
  })) {
    test(`input event.composed should be true and cross shadow dom boundary - ${type}`, async ({ screen }) => {
      await screen.navigate('/empty.html');
      await screen.navigate(content(`<body><script>
      const div = document.createElement('div');
      const shadowRoot = div.attachShadow({mode: 'open'});
      shadowRoot.innerHTML = '<input type=${type}></input>';
      document.body.appendChild(div);
    </script></body>`));
      await screen.evaluate(`() => {
        window.firedBodyEvents = [];
        for (const event of ['input', 'change'])
          document.body.addEventListener(event, (e) => window.firedBodyEvents.push(e.type + ':' + e.composed), false);
      }`);
      await screen.evaluate(`() => {
        window.firedEvents = [];
        const input = document.querySelector('div').shadowRoot.querySelector('input');
        for (const event of ['input', 'change'])
          input.addEventListener(event, (e) => window.firedEvents.push(e.type + ':' + e.composed), false);
      }`);
      await screen.locator('input').fill(value);
      expect(await screen.evaluate('firedEvents')).toEqual(['input:true', 'change:false']);
      expect(await screen.evaluate('firedBodyEvents')).toEqual(['input:true']);
    });
  }

  test('should fill time input', async ({ screen }) => {
    await screen.navigate(content('<input type=time>'));
    await screen.locator('input').fill('13:15');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('13:15');
  });

  test('should fill month input', async ({ screen }) => {
    await screen.navigate(content('<input type=month>'));
    await screen.locator('input').fill('2020-07');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('2020-07');
  });

  test('should fill week input', async ({ screen }) => {
    await screen.navigate(content('<input type=week>'));
    await screen.locator('input').fill('2020-W50');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('2020-W50');
  });


  test('should fill datetime-local input', async ({ screen }) => {
    await screen.navigate(content('<input type=datetime-local>'));
    await screen.locator('input').fill('2020-03-02T05:15');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('2020-03-02T05:15');
    await screen.locator('input').fill('2020-03-02T06:20:00');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('2020-03-02T06:20');
  });

  test('should fill contenteditable', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('div[contenteditable]').fill('some value');
    expect(await screen.evaluate("() => document.querySelector('div[contenteditable]').textContent")).toBe('some value');
  });

  test('should fill contenteditable with new lines', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.navigate(content('<div contenteditable="true"></div>'));
    await screen.locator('div[contenteditable]').fill('John\nDoe');
    expect(await screen.evaluate("() => document.querySelector('div[contenteditable]').innerText")).toBe('John\nDoe');
  });

  test('should not double-fill in contenteditable with beforeinput handler in Firefox', async ({ screen }) => {
    await screen.navigate(content(`
      <div id="editor" contenteditable="true"></div>
      <script>
        const editor = document.getElementById('editor');
        editor.addEventListener('beforeinput', (event) => {
          event.preventDefault();
          editor.textContent = event.data;
        });
      </script>
    `));
    const locator = screen.locator('#editor');
    const testValue = 'Playwright';
    await locator.fill(testValue);
    await expect(locator).toHaveText(testValue);
  });

  test('should fill elements with existing value and selection', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');

    await screen.evaluate("() => { document.querySelector('input').value = 'value one'; }");
    await screen.locator('input').fill('another value');
    expect(await screen.evaluate('result')).toBe('another value');

    await screen.evaluate("() => { const input = document.querySelector('input'); input.selectionStart = 1; input.selectionEnd = 2; }");
    await screen.locator('input').fill('maybe this one');
    expect(await screen.evaluate('result')).toBe('maybe this one');

    await screen.evaluate(`() => {
      const div = document.querySelector('div[contenteditable]');
      div.innerHTML = 'some text <span>some more text<span> and even more text';
      const range = document.createRange();
      range.selectNodeContents(div.querySelector('span'));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }`);
    await screen.locator('div[contenteditable]').fill('replace with this');
    expect(await screen.evaluate("() => document.querySelector('div[contenteditable]').textContent")).toBe('replace with this');
  });

  test('should throw nice error without injected script stack when element is not an <input>', async ({ screen }) => {
    await screen.navigate(content('<select><option>value1</option></select>'));
    const error = await screen.locator('select').fill('').catch((caught: Error) => caught);
    expect((error as Error).message).toContain('Element is not an <input>, <textarea> or [contenteditable] element');
  });

  test('should retry on disabled element', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.evaluate("() => { document.querySelector('input').disabled = true; }");
    let done = false;
    const promise = screen.locator('input').fill('some value', { timeout: 10_000 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToFill);
    expect(done).toBe(false);
    expect(await screen.evaluate('result')).toBe('');

    await screen.evaluate("() => { document.querySelector('input').disabled = false; }");
    await promise;
    expect(await screen.evaluate('result')).toBe('some value');
  });

  test('should retry on readonly element', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.evaluate("() => { document.querySelector('textarea').readOnly = true; }");
    let done = false;
    const promise = screen.locator('textarea').fill('some value', { timeout: 10_000 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToFill);
    expect(done).toBe(false);
    expect(await screen.evaluate('result')).toBe('');

    await screen.evaluate("() => { document.querySelector('textarea').readOnly = false; }");
    await promise;
    expect(await screen.evaluate('result')).toBe('some value');
  });

  test('should retry on invisible element', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.evaluate("() => { document.querySelector('input').style.display = 'none'; }");
    let done = false;
    const promise = screen.locator('input').fill('some value', { timeout: 10_000 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToFill);
    expect(done).toBe(false);
    expect(await screen.evaluate('result')).toBe('');

    await screen.evaluate("() => { document.querySelector('input').style.display = 'inline'; }");
    await promise;
    expect(await screen.evaluate('result')).toBe('some value');
  });

  test('should be able to fill the body', async ({ screen }) => {
    await screen.navigate(content('<body contentEditable="true"></body>'));
    await screen.locator('body').fill('some value');
    expect(await screen.evaluate('() => document.body.textContent')).toBe('some value');
  });

  test('should fill fixed position input', async ({ screen }) => {
    await screen.navigate(content("<input style='position: fixed;' />"));
    await screen.locator('input').fill('some value');
    expect(await screen.evaluate("() => document.querySelector('input').value")).toBe('some value');
  });

  test('should be able to fill when focus is in the wrong frame', async ({ screen }) => {
    await screen.navigate(content(`
      <div contentEditable="true"></div>
      <iframe></iframe>
    `));
    await screen.locator('iframe').focus();
    await screen.locator('div').fill('some value');
    expect(await screen.evaluate("() => document.querySelector('div').textContent")).toBe('some value');
  });

  test('should be able to fill the input[type=number]', async ({ screen }) => {
    await screen.navigate(content('<input id="input" type="number"></input>'));
    await screen.locator('input').fill('42');
    expect(await screen.evaluate('() => window.input.value')).toBe('42');
  });

  test('should be able to fill exponent into the input[type=number]', async ({ screen }) => {
    await screen.navigate(content('<input id="input" type="number"></input>'));
    await screen.locator('input').fill('-10e5');
    expect(await screen.evaluate('() => window.input.value')).toBe('-10e5');
  });

  test('should be able to fill input[type=number] with empty string', async ({ screen }) => {
    await screen.navigate(content('<input id="input" type="number" value="123"></input>'));
    await screen.locator('input').fill('');
    expect(await screen.evaluate('() => window.input.value')).toBe('');
  });

  test('should not be able to fill text into the input[type=number]', async ({ screen }) => {
    await screen.navigate(content('<input id="input" type="number"></input>'));
    const error = await screen.locator('input').fill('abc').catch((caught: Error) => caught);
    expect((error as Error).message).toContain('Cannot type text into input[type=number]');
  });

  test('should be able to clear using fill()', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.locator('input').fill('some value');
    expect(await screen.evaluate('result')).toBe('some value');
    await screen.locator('input').fill('');
    expect(await screen.evaluate('result')).toBe('');
  });

  test('should not throw when fill causes navigation', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    await screen.navigate(content('<input type=date>'));
    await screen.evaluate("() => document.querySelector('input').addEventListener('input', () => window.location.href = '/empty.html')");
    await Promise.all([
      screen.locator('input').fill('2020-03-02'),
      screen.waitForURL(/empty\.html/),
    ]);
    expect(await screen.url()).toContain('empty.html');
  });

  test('fill back to back', async ({ screen }) => {
    await screen.navigate(content('<input id="one"></input><input id="two"></input>'));
    await screen.locator('#one').fill('first value');
    await screen.locator('#two').fill('second value');
    await expect(screen.locator('#one')).toHaveValue('first value');
    await expect(screen.locator('#two')).toHaveValue('second value');
  });

  test('should fill contenteditable with focus handler that collapses selection', async ({ screen }) => {
    await screen.navigate(content(`
      <div contenteditable="true">initial text</div>
      <script>
        const editor = document.querySelector('[contenteditable]');
        editor.addEventListener('focus', () => {
          const selection = window.getSelection();
          if (selection.rangeCount > 0)
            selection.collapseToEnd();
        });
      </script>
    `));
    await screen.locator('div[contenteditable]').fill('some value');
    expect(await screen.locator('div[contenteditable]').textContent()).toBe('some value');
  });
});
