/** Clicks, checks, and key presses that close their own popup tab, in real browsers through the public `launch(bidi())` API. */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { bidi } from '../../src/engine-entry.ts';
import { BROWSERS } from './browsers.ts';

const ROUTES: Record<string, string> = {
  '/opener': `<!doctype html><script>window.heard = []</script><button onclick="window.open('/popup', '_blank')">Open</button><button onclick="window.open('/framed-popup', '_blank')">OpenFramed</button>`,
  '/framed-popup': `<!doctype html><style>body{margin:0}iframe{display:block;border:0;width:200px;height:60px}</style><iframe src="/closing-frame"></iframe>`,
  '/closing-frame': `<!doctype html><style>body{margin:0}button{display:block;border:0;width:200px;height:60px}</style><button onpointerdown="top.close()">FrameCloseOnPointerDown</button>`,
  '/popup': `<!doctype html><style>body{margin:0}button{display:block;border:0;width:200px;height:60px}</style><button onclick="window.close()">CloseOnClick</button><button onpointerdown="window.close()">CloseOnPointerDown</button><button onpointerdown="setTimeout(() => window.close(), 300)">CloseLater</button><input type="checkbox" aria-label="CloseOnChange" onchange="window.close()"><div><template shadowrootmode="open"><input type="checkbox" aria-label="ShadowCloseOnChange" onchange="window.close()"></template></div><input type="checkbox" aria-label="RefuseThenClose" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)"><input type="checkbox" aria-label="RefuseAndClose" onclick="event.preventDefault(); window.close()"><input type="checkbox" aria-label="CheckedRefuseAndClose" checked onclick="event.preventDefault(); window.close()"><input type="checkbox" aria-label="CloseOnPress" onpointerdown="window.close()"><div role="checkbox" aria-checked="false" aria-label="SaveThenClose" tabindex="0" onclick="setTimeout(() => { this.setAttribute('aria-checked', 'true'); window.close(); }, 300)">Save</div><input type="checkbox" aria-label="UndoThenClose" onchange="this.checked = false; setTimeout(() => window.close(), 300)"><input type="checkbox" aria-label="SaveLaterThenClose" onchange="if (this.dataset.saved) return window.close(); this.checked = false; this.dataset.saved = 'yes'; setTimeout(() => this.click(), 300)"><button onpointerenter="opener.heard.push('pointerenter'); window.close()" onpointerdown="opener.heard.push('pointerdown')">CloseOnEnter</button><button onkeydown="opener.heard.push(event.key); if (event.key === 'Shift') window.close()">CloseOnShift</button><iframe src="/frame"></iframe>`,
  '/frame': `<!doctype html><input type="checkbox" aria-label="RemoveFrame" onchange="frameElement.remove()">`,
  '/plain': `<!doctype html><style>body{margin:0}button{display:block;border:0;width:200px;height:60px}</style><button>Plain</button><input type="checkbox" aria-label="PlainBox">`,
};

/** The centre of the popup's button that closes it on click, and the one that closes it on pointerdown. */
const ON_CLICK = { x: 100, y: 30 };
const ON_POINTER_DOWN = { x: 100, y: 90 };

describe.each(BROWSERS)('a popup closed by its own input on BiDi in %s', (browser) => {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    // A frame of this page never finishes loading: the server never answers.
    if (pathname === '/stalled') return;
    const html = ROUTES[pathname];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });
  let host: Context<ReturnType<typeof bidi>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    host = await launch(bidi({ browser }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    await host?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  type Session = Context<ReturnType<typeof bidi>>;
  type Popup = Awaited<ReturnType<Session['waitForScreen']>>;

  /** Opens the popup once per input, runs the input on it, and checks that only the opener is left. */
  async function closeWith(inputs: ((popup: Popup) => Promise<void>)[]): Promise<void> {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    for (const input of inputs) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await input(popup);
      expect(await session.screens()).toHaveLength(1);
    }
  }

  it('treats a tap at a point in a frame whose button closes the popup tab on pointerdown as done', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'OpenFramed').click());
    await popup.frameLocator('iframe').getByRole('button', 'FrameCloseOnPointerDown').waitFor({ state: 'visible' });
    await popup.tapAt({ x: 100, y: 30 });
    expect(await session.screens()).toHaveLength(1);
  });

  it('acts on a page at once while a frame of it is still loading', async () => {
    await using session = await host.create();
    await session.screen.navigate('/plain');
    await session.screen.evaluate("document.body.append(Object.assign(document.createElement('iframe'), { src: '/stalled' }))");
    const button = session.screen.getByRole('button', 'Plain');
    for (const [name, act] of [
      ['click()', () => button.click()],
      ['tap()', () => button.tap()],
      ["press('Enter')", () => button.press('Enter')],
      ['check()', () => session.screen.getByRole('checkbox', 'PlainBox').check()],
      ['tapAt()', () => session.screen.tapAt({ x: 100, y: 30 })],
    ] as const) {
      const started = performance.now();
      await act();
      expect(performance.now() - started, name).toBeLessThan(1000);
    }
  });

  it('treats a key press that closes its own popup tab as done, with or without a modifier', async () => {
    await closeWith([(popup) => popup.getByRole('button', 'CloseOnClick').press('Enter'), (popup) => popup.getByRole('button', 'CloseOnClick').press('Shift+Enter')]);
  });

  it('treats a click that closes its own popup tab before the rest of its input lands as done', async () => {
    await closeWith([
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').click(),
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').click({ modifiers: ['Shift'] }),
      (popup) => popup.getByRole('button', 'CloseOnPointerDown').secondaryTap(),
      (popup) => popup.getByRole('button', 'CloseOnClick').dblclick(),
      (popup) => popup.getByRole('button', 'CloseOnClick').click({ count: 3 }),
      (popup) => popup.tapAt(ON_POINTER_DOWN),
      (popup) => popup.doubleTapAt(ON_CLICK),
    ]);
  });

  it('treats a check whose change closes its own popup tab as done, in the page and in a shadow root', async () => {
    await closeWith([(popup) => popup.getByRole('checkbox', 'CloseOnChange').check(), (popup) => popup.getByRole('checkbox', 'ShadowCloseOnChange').check()]);
  });

  it('treats a check whose app undoes the change, then makes it again and closes its popup tab, as done', async () => {
    await closeWith([(popup) => popup.getByRole('checkbox', 'SaveLaterThenClose').check()]);
  });

  it('fails a check whose app undoes the change, then closes its popup tab', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'UndoThenClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
  });

  it('fails a check or an uncheck whose box refuses the click as its popup tab closes, or closes before the click lands', async () => {
    await closeWith([
      (popup) => expect(popup.getByRole('checkbox', 'RefuseAndClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' }),
      (popup) => expect(popup.getByRole('checkbox', 'CheckedRefuseAndClose').uncheck()).rejects.toMatchObject({ code: 'ACTION_FAILED' }),
      (popup) => expect(popup.getByRole('checkbox', 'CloseOnPress').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' }),
    ]);
  });

  // Firefox drops what a page reports once it called window.close(), so there the check cannot tell the save from a refusal.
  it('treats a check whose app saves it, then closes its popup tab, as done, or fails it as an input that may have committed where the browser drops the report', async () => {
    await closeWith([
      async (popup) => {
        const checking = popup.getByRole('checkbox', 'SaveThenClose').check();
        if (browser === 'chromium') return await checking;
        await expect(checking).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the tab closed while the input was sent') });
      },
    ]);
  });

  it('fails a check whose box removes its own frame at once, with its tab still open', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const started = performance.now();
    await expect(popup.frameLocator('iframe').getByRole('checkbox', 'RemoveFrame').check({ timeout: 3000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await session.screens()).toHaveLength(2);
  });

  // Whether the browser still sends the press to a page that asked to close is a race: the outcome follows what the page heard.
  const presses: [string, string, (popup: Popup) => Promise<void>][] = [
    ['click', 'pointerdown', (popup) => popup.getByRole('button', 'CloseOnEnter').click()],
    ['key press', 'Enter', (popup) => popup.getByRole('button', 'CloseOnShift').press('Shift+Enter')],
  ];

  it.each(presses)('treats a %s whose popup tab closes before its own press as done only when that press reached the page', async (_name, press, act) => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const outcome = await act(popup).then(
      () => 'done',
      (cause: unknown) => (cause instanceof Error && 'code' in cause ? cause.code : cause),
    );
    const heard = await session.screen.evaluate<string[]>('window.heard');
    expect(outcome).toBe(heard.includes(press) ? 'done' : 'ACTION_FAILED');
    expect(await session.screens()).toHaveLength(1);
  });

  it('fails a second tap on a popup tab the first tap closed', async () => {
    await closeWith([
      async (popup) => {
        await popup.tapAt(ON_CLICK);
        await expect(popup.tapAt(ON_CLICK)).rejects.toThrow();
      },
    ]);
  });

  it('fails a check its box refuses, though its popup tab closes after a read found the box unchanged', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('checkbox', 'RefuseThenClose').check()).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('the tab closed while the input was sent') });
  });

  it('fails a tap at a point that waited for a long press whose popup tab closed meanwhile', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await popup.evaluate(() => {
      Reflect.set(window, 'pressed', new Promise((resolve) => addEventListener('pointerdown', resolve, { once: true })));
      return null;
    });
    const pressing = popup.getByRole('button', 'CloseLater').longPress({ duration: 900 }).catch(() => undefined);
    await popup.evaluate(async () => {
      await Reflect.get(window, 'pressed');
      return null;
    });
    await expect(popup.tapAt(ON_CLICK)).rejects.toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('the tab closed') });
    await pressing;
  });

  it('fails a click or a key press on a popup tab that closed before it', async () => {
    await using session = await host.create();
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    const button = popup.getByRole('button', 'CloseOnClick');
    await popup.evaluate(() => {
      setTimeout(() => window.close());
      return null;
    });
    await expect.poll(async () => (await session.screens()).length).toBe(1);
    await expect(button.click({ timeout: 1000 })).rejects.toThrow();
    await expect(button.press('Enter', { timeout: 1000 })).rejects.toThrow();
  });
});
