/** Clicks, checks, and key presses that close their own window, on a real app through the public `launch(electron())` API. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const OPENER = `<title>Opener</title><button onclick="window.open('popup.html')">Open</button>`;

// Each control closes the window a different way: on click, on mousedown, on its change, on a timer after it refuses
// its click, at once as it refuses its click, on mousedown before its click, as its app saves it, on a timer after its
// app undoes its change, as its app saves it again later, in its click handler, in its input handler, in a click
// handler on its root as a React app's, as it takes focus, and on a Shift keydown. SaveAndLeave removes itself as its
// app saves it, with its window still open. Quit asks the app to quit, and keeps its window busy so the input is still on its way when the
// app closes the window.
const POPUP = `<title>Popup</title>
<style>body { margin: 0 } button { display: block; border: 0; width: 200px; height: 60px }</style>
<button onclick="window.close()">CloseOnClick</button>
<button onmousedown="window.close()">CloseOnMouseDown</button>
<input type="checkbox" aria-label="CloseOnChange" onchange="window.close()">
<input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">
<input type="checkbox" aria-label="RefuseAndClose" onclick="event.preventDefault(); window.close()">
<input type="checkbox" aria-label="CheckedCloseOnChange" checked onchange="window.close()">
<input type="checkbox" aria-label="CloseOnPress" onmousedown="window.close()">
<div role="checkbox" aria-checked="false" aria-label="SaveThenClose" tabindex="0" onclick="setTimeout(() => { this.setAttribute('aria-checked', 'true'); window.close(); }, 300)">Save</div>
<input type="checkbox" aria-label="UndoThenClose" onchange="this.checked = false; setTimeout(() => window.close(), 300)">
<input type="checkbox" aria-label="SaveLaterThenClose" onchange="if (this.dataset.saved) return window.close(); this.checked = false; this.dataset.saved = 'yes'; setTimeout(() => this.click(), 300)">
<div role="checkbox" aria-checked="false" aria-label="SaveAndLeave" tabindex="0" onclick="this.setAttribute('aria-checked', 'true'); this.remove()">Leave</div>
<input type="checkbox" aria-label="CloseInClickHandler" onclick="window.close()">
<input type="checkbox" aria-label="CloseInInputHandler" oninput="window.close()">
<div id="root"><input type="checkbox" aria-label="CloseInDelegatedHandler"></div>
<input aria-label="CloseOnFocus" onfocus="window.close()">
<button onmousedown="quit()" onkeydown="quit()">Quit</button>
<script>
addEventListener('keydown', (event) => event.key === 'Shift' && window.close());
document.getElementById('root').addEventListener('click', (event) => event.target.getAttribute('aria-label') === 'CloseInDelegatedHandler' && window.close());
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
  let host: Context<ReturnType<typeof electron>>;

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-closing-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'opener.html'), OPENER);
    writeFileSync(path.join(directory, 'popup.html'), POPUP);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'closing-test', main: 'main.js' }));
    host = await launch(electron({ executablePath: electronBinary() }), { app: { appPath: '.' }, cwd: directory });
  });

  afterAll(async () => {
    await host?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  type Session = Context<ReturnType<typeof electron>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /** Opens the popup once per input, runs the input on it, and checks that only the opener is left. */
  async function closeWith(inputs: [string, (popup: Popup) => Promise<void>][]): Promise<void> {
    await using session = await host.create();
    await session.app.open();
    for (const [name, input] of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      expect(await session.screens(), name).toHaveLength(1);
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
      ['tapAt() on mousedown', (popup) => popup.tapAt({ x: 100, y: 90 })],
    ]);
  });

  it('treats a check or an uncheck whose change closes its own window as done', async () => {
    await closeWith([
      ['check()', (popup) => popup.getByRole('checkbox', 'CloseOnChange').check()],
      ['uncheck()', (popup) => popup.getByRole('checkbox', 'CheckedCloseOnChange').uncheck()],
      ['check() saved later', (popup) => popup.getByRole('checkbox', 'SaveThenClose').check()],
      ['check() undone, then saved later', (popup) => popup.getByRole('checkbox', 'SaveLaterThenClose').check()],
      ['check() closing in its click handler', (popup) => popup.getByRole('checkbox', 'CloseInClickHandler').check()],
      ['check() closing in its input handler', (popup) => popup.getByRole('checkbox', 'CloseInInputHandler').check()],
      ['check() closing in a click handler on its root', (popup) => popup.getByRole('checkbox', 'CloseInDelegatedHandler').check()],
    ]);
  });

  it('fails a check whose app undoes the change, then closes the window', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'UndoThenClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
  });

  it('checks a custom box that removes itself as its app saves it, with no error in the app', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.getByRole('checkbox', 'SaveAndLeave').check();
    expect(await popup.getByRole('checkbox', 'SaveAndLeave').count()).toBe(0);
    expect(await session.app.errors.snapshot()).toEqual([]);
  });

  it('fails a check whose box refuses the click as its window closes, or whose window closes before the click lands', async () => {
    await using session = await host.create();
    await session.app.open();
    for (const name of ['RefuseThenClose', 'RefuseAndClose', 'CloseOnPress']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', name).check(), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      await expect.poll(async () => (await session.screens()).length).toBe(1);
    }
  });

  it('fails a key press whose element closes its window as it takes focus, before the key is sent', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('textbox', 'CloseOnFocus').press('a')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails a click or a key press whose app quits under it', async () => {
    for (const [name, input] of [
      ['click()', (popup: Popup) => popup.getByRole('button', 'Quit').click()],
      ["press('Enter')", (popup: Popup) => popup.getByRole('button', 'Quit').press('Enter')],
    ] as const) {
      await using session = await host.create();
      await session.app.open();
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(input(popup), name).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it('fails a click or a key press on a window that closed before it', async () => {
    await using session = await host.create();
    await session.app.open();
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const button = popup.getByRole('button', 'CloseOnClick');
    await popup.evaluate(() => {
      setTimeout(() => window.close());
      return null;
    });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
    await expect(button.click({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
    await expect(button.press('Enter', { timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the screen has closed') });
  });
});
