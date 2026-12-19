/** Clicks, checks, and key presses that close their own window, on a real app through the public `launch(electron())` API. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type Context, type PreparedEngine } from '@e2e-dev/core';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const OPENER = `<title>Opener</title><button onclick="window.open('popup.html')">Open</button>`;

// Quit keeps its window busy after it asks the app to quit, so the input is still on its way when the app closes the
// window.
const POPUP = `<title>Popup</title>
<style>body { margin: 0 } button { display: block; border: 0; width: 200px; height: 60px }</style>
<button onclick="window.close()">CloseOnClick</button>
<button onmousedown="window.close()">CloseOnMouseDown</button>
<input type="checkbox" aria-label="CloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">
<input type="checkbox" aria-label="RefuseAndClose" onclick="event.preventDefault(); window.close()">
<input type="checkbox" aria-label="RevertLater" onclick="window.addEventListener('change', () => { this.checked = !this.checked; window.close(); })">
<input type="checkbox" aria-label="CheckedCloseOnChange" checked onchange="window.close()">
<input type="checkbox" aria-label="CloseOnPress" onmousedown="window.close()">
<div role="checkbox" aria-checked="false" aria-label="CustomCloseOnClick" tabindex="0" onclick="this.setAttribute('aria-checked', 'true'); window.close()">Custom</div>
<input type="checkbox" aria-label="NavigateOnChange" onchange="location.href = 'opener.html'">
<input type="checkbox" aria-label="UndoAndClose" onchange="this.checked = false; window.close()">
<input id="behind" type="checkbox"><label for="behind" onclick="event.preventDefault(); behind.click(); behind.checked = false; window.close()">AcceptBehind</label>
<div role="checkbox" aria-checked="false" aria-label="SaveAndLeave" tabindex="0" onclick="this.setAttribute('aria-checked', 'true'); this.remove()">Leave</div>
<input type="checkbox" aria-label="CloseInClickHandler" onclick="window.close()">
<input aria-label="CloseOnFocus" onfocus="window.close()">
<div id="shadow"></div>
<label><input type="checkbox" onchange="window.close()">LabelCloseOnChange</label>
<input type="radio" aria-label="RadioCloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="UndoOnWindow">
<button onmousedown="quit()" onkeydown="quit()">Quit</button>
<script>
addEventListener('keydown', (event) => (event.key === 'Shift' || event.key === 'Escape') && window.close());
document.getElementById('shadow').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" aria-label="ShadowCloseOnChange" onchange="window.close()">';
addEventListener('change', (event) => {
  if (event.target.getAttribute('aria-label') !== 'UndoOnWindow') return;
  event.target.checked = false;
  window.close();
});
function quit() {
  document.title = 'Quit';
  const end = Date.now() + 1000;
  while (Date.now() < end);
}
</script>`;

const MAIN = `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.on('web-contents-created', (_event, contents) => contents.on('page-title-updated', (_event, title) => title === 'Quit' && app.quit()));
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400 }).loadFile('opener.html'));
`;

describe('a window closed by its own input on Electron', () => {
  let directory = '';
  let host: PreparedEngine<ReturnType<typeof electron>>;

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-closing-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'opener.html'), OPENER);
    writeFileSync(path.join(directory, 'popup.html'), POPUP);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'closing-test', main: 'main.js' }));
    host = prepare(electron({ executablePath: electronBinary() }), { app: { appPath: '.' }, cwd: directory });
  });

  afterAll(async () => {
    await host?.dispose();
    rmSync(directory, { recursive: true, force: true });
  });

  type Session = Context<ReturnType<typeof electron>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /**
   * Opens the popup once per input, runs the input on it, and waits until only the opener is left. An input that
   * closes its window can be done before the window's close reaches the engine, so the popup can still be listed.
   */
  async function closeWith(inputs: [string, (popup: Popup) => Promise<void>][]): Promise<void> {
    await using session = await launch(host);
    await session.app.open();
    for (const [name, input] of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      await expect.poll(async () => (await session.screens()).length, { message: name }).toBe(1);
    }
  }

  it('treats a click or a key press that closes its own window as done', async () => {
    await closeWith([
      ['click()', (popup) => popup.getByRole('button', 'CloseOnClick').click()],
      ['click() on mousedown', (popup) => popup.getByRole('button', 'CloseOnMouseDown').click()],
      ['dblclick()', (popup) => popup.getByRole('button', 'CloseOnClick').dblclick()],
      ['click() with Shift', (popup) => popup.getByRole('button', 'CloseOnClick').click({ modifiers: ['Shift'] })],
      ["press('Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Enter')],
      ["press('Shift+Enter')", (popup) => popup.getByRole('button', 'CloseOnClick').press('Shift+Enter')],
      ["keyboard.press('Escape')", (popup) => popup.keyboard.press('Escape')],
      ["keyboard.press('Shift+Enter')", (popup) => popup.keyboard.press('Shift+Enter')],
      ['tapAt() on mousedown', (popup) => popup.tapAt({ x: 100, y: 90 })],
    ]);
  });

  it('treats a check or an uncheck whose change closes its own window as done', async () => {
    await closeWith([
      ['check()', (popup) => popup.getByRole('checkbox', 'CloseOnChange').check()],
      ['uncheck()', (popup) => popup.getByRole('checkbox', 'CheckedCloseOnChange').uncheck()],
      ['check() closing in its click handler', (popup) => popup.getByRole('checkbox', 'CloseInClickHandler').check()],
      ['check() in a shadow root', (popup) => popup.getByRole('checkbox', 'ShadowCloseOnChange').check()],
      ['check() on its label', (popup) => popup.getByText('LabelCloseOnChange').check()],
      ['check() on a radio', (popup) => popup.getByRole('radio', 'RadioCloseOnChange').check()],
    ]);
  });

  it('fails a check whose box refuses the click, whose app undoes the change, or that is no native box, as its window closes', async () => {
    await using session = await launch(host);
    await session.app.open();
    for (const [name, check] of [
      ['RefuseAndClose', (popup: Popup) => popup.getByRole('checkbox', 'RefuseAndClose').check()],
      ['RefuseThenClose', (popup: Popup) => popup.getByRole('checkbox', 'RefuseThenClose').check()],
      ['UndoAndClose', (popup: Popup) => popup.getByRole('checkbox', 'UndoAndClose').check()],
      ['UndoOnWindow', (popup: Popup) => popup.getByRole('checkbox', 'UndoOnWindow').check()],
      ['RevertLater', (popup: Popup) => popup.getByRole('checkbox', 'RevertLater').check()],
      ['CloseOnPress', (popup: Popup) => popup.getByRole('checkbox', 'CloseOnPress').check()],
      ['AcceptBehind', (popup: Popup) => popup.getByText('AcceptBehind').check()],
      ['CustomCloseOnClick', (popup: Popup) => popup.getByRole('checkbox', 'CustomCloseOnClick').check()],
    ] as const) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(check(popup), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length, { message: name }).toBe(1);
    }
  });

  it('checks a custom box that removes itself as its app saves it, with no error in the app', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.getByRole('checkbox', 'SaveAndLeave').check();
    expect(await popup.getByRole('checkbox', 'SaveAndLeave').count()).toBe(0);
    expect(await session.app.errors.snapshot()).toEqual([]);
  });

  it('checks a box whose change navigates its window, without waiting for the window to close', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.getByRole('checkbox', 'NavigateOnChange').check({ timeout: 500 });
    await expect.poll(() => popup.getByRole('button', 'Open').count()).toBe(1);
  });

  it('fails a key press on a window that the input before it closed', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.getByRole('button', 'CloseOnClick').click();
    await expect(popup.keyboard.press('a')).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
  });

  it('fails a key press whose element closes its window as it takes focus, before the key is sent', async () => {
    await using session = await launch(host);
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('textbox', 'CloseOnFocus').press('a')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a click or a key press whose app quits under it', async () => {
    for (const [name, input] of [
      ['click()', (popup: Popup) => popup.getByRole('button', 'Quit').click()],
      ["press('Enter')", (popup: Popup) => popup.getByRole('button', 'Quit').press('Enter')],
    ] as const) {
      await using session = await launch(host);
      await session.app.open();
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(input(popup), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });
});
