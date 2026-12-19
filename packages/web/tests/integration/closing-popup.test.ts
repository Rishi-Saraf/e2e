/** A `check()` or `uncheck()` whose change closes its own popup tab, through the public `launch(web())` API. */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web, type BrowserName } from '../../src/index.ts';
import { closeRemoteChrome, launchRemoteChrome, type RemoteChrome } from '../helpers/cdp-host.ts';

const ROUTES: Readonly<Record<string, string>> = {
  '/opener': `<!doctype html>
    <button onclick="window.open('/popup', '_blank')">Open</button>
    <button onclick="window.open('/covered', '_blank')">Open covered</button>
    <button onclick="window.open('/disabled', '_blank')">Open disabled</button>
    <button onclick="window.open('/pointer', '_blank')">Open pointer</button>
    <label><input type="checkbox" checked><span role="switch" aria-checked="false">Stuck switch</span></label>`,
  '/pointer': `<!doctype html>
    <style>body{margin:0}button{display:block;width:100px;height:40px}</style>
    <button onclick="window.close()">Close</button>
    <button onmousedown="window.close()">Close on press</button>`,
  // The page counts the change listeners on its window. Its box turns into a text field as it is clicked, so the
  // check fails at its first read, before any change fires.
  '/cleanup': `<!doctype html>
    <script>
      const active = new Set();
      window.changeListeners = () => active.size;
      const add = window.addEventListener.bind(window);
      const remove = window.removeEventListener.bind(window);
      window.addEventListener = (type, listener, options) => {
        if (type === 'change') active.add(listener);
        return add(type, listener, options);
      };
      window.removeEventListener = (type, listener, options) => {
        if (type === 'change') active.delete(listener);
        return remove(type, listener, options);
      };
    </script>
    <label><input type="checkbox" onclick="event.preventDefault(); window.during = changeListeners(); this.type = 'text'">Turns</label>`,
  // The box shows a cover once the pointer reaches it, so the click waits for the cover to go. Playwright's click
  // lands on the cover, which it blocks and retries, its log already naming the click as performed. The tab then
  // closes on its own while the click waits.
  '/covered': `<!doctype html>
    <label><input type="checkbox" onmouseover="document.getElementById('cover').style.display = 'block'">Covered</label>
    <div id="cover" style="display:none;position:fixed;inset:0"></div>
    <script>setTimeout(() => window.close(), 1000)</script>`,
  // The box stays disabled, so the click waits for it to be enabled and never goes out. The tab then closes on its
  // own.
  '/disabled': `<!doctype html>
    <label><input type="checkbox" disabled>Disabled</label>
    <script>setTimeout(() => window.close(), 1000)</script>`,
  '/popup': `<!doctype html>
    <label><input type="checkbox" onchange="window.close()">Done</label>
    <label><input type="checkbox" onchange="window.close()"><span>Span done</span></label>
    <label><input type="radio" name="pick" onchange="window.close()">Radio done</label>
    <label><input type="checkbox" onchange="window.close()"><span role="switch" aria-checked="false">Switch done</span></label>
    <label><input type="checkbox" checked onchange="window.close()">Keep open</label>
    <label><input type="checkbox" onclick="event.preventDefault(); setTimeout(() => window.close(), 300)">Refuse</label>
    <label><input type="checkbox" onclick="event.preventDefault(); window.close()">Refuse now</label>
    <label><input type="checkbox" onchange="this.checked = false; window.close()">Revert</label>
    <label><input type="checkbox" class="window-revert">Revert on window</label>
    <label><input type="checkbox" onclick="this.dispatchEvent(new Event('change', { bubbles: true })); event.preventDefault(); window.close()">Send own change</label>
    <div id="host"></div>
    <script>
      window.addEventListener('change', (event) => {
        if (!event.target.classList.contains('window-revert')) return;
        event.target.checked = false;
        window.close();
      });
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
        '<label><input type="checkbox" onchange="window.close()">Shadow done</label>';
    </script>`,
};

/** What a check whose click never went out fails with, as a partial error. */
type Failure = { readonly code?: string; readonly message?: unknown };

/**
 * The browsers a popup opens in, Firefox and WebKit where Playwright's builds
 * are installed. `reportsClose` is whether the browser reports a box's change
 * as the change closes its page. `covered` and `disabled` are how a check
 * fails when its popup tab closes before its click goes out. Chromium runs on
 * the engine's own protocol client, which fails it as an app that closed.
 * Firefox and WebKit run on Playwright, whose log names a click a cover
 * blocks as performed, so there it fails as a click that changed nothing, and
 * a click that waited for a disabled box fails with Playwright's reason.
 */
const BROWSERS: readonly { readonly name: BrowserName; readonly installed: boolean; readonly reportsClose: boolean; readonly covered: Failure; readonly disabled: Failure }[] = [
  { name: 'chromium', installed: true, reportsClose: true, covered: { code: 'APP_NOT_OPEN' }, disabled: { code: 'APP_NOT_OPEN' } },
  {
    name: 'firefox',
    installed: existsSync(firefox.executablePath()),
    // FIXME: Playwright's Firefox drops the answer the page sends as its change closes it, so a check that closes its
    // popup fails there.
    reportsClose: false,
    covered: { code: 'ACTION_FAILED' },
    disabled: { message: expect.stringMatching(/element is not enabled/) },
  },
  {
    name: 'webkit',
    installed: existsSync(webkit.executablePath()),
    reportsClose: true,
    covered: { code: 'ACTION_FAILED' },
    disabled: { message: expect.stringMatching(/element is not enabled/) },
  },
];

type Screen = Awaited<ReturnType<typeof launch>>['screen'];

/** Changes whose box closes its popup tab: a box by role, in a shadow root, and through its label text. */
const CLOSING_CHANGES: readonly (readonly [string, (popup: Screen) => Promise<void>])[] = [
  ['check', (popup) => popup.getByRole('checkbox', 'Done').check()],
  ['uncheck', (popup) => popup.getByRole('checkbox', 'Keep open').uncheck()],
  ['shadow root', (popup) => popup.getByRole('checkbox', 'Shadow done').check()],
  ['label text', (popup) => popup.getByText('Done').check()],
  ['span in a label', (popup) => popup.getByText('Span done').check()],
  ['radio', (popup) => popup.getByRole('radio', 'Radio done').check()],
];

describe.each(BROWSERS)('a popup tab a checkbox closes, in $name', ({ name, installed, reportsClose, covered, disabled }) => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    if (installed) prepared = prepare(web({ browser: name }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.skipIf(!installed)('treats a check or an uncheck whose change closes its own popup tab as done where the browser reports the change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const [label, change] of CLOSING_CHANGES) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      const changed = change(popup);
      if (reportsClose) await expect(changed, label).resolves.toBeUndefined();
      else await expect(changed, label).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      expect(await session.screens(), label).toHaveLength(1);
    }
  });

  it.skipIf(!installed)('fails a check on a switch inside a label when the label box changes instead', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
    await expect(popup.getByRole('switch', 'Switch done').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(session.screen.getByRole('switch', 'Stuck switch').check({ timeout: 2_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it.skipIf(!installed)('fails a check whose box refuses the click or is set back as its popup tab closes', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const box of ['Refuse', 'Refuse now', 'Revert', 'Revert on window', 'Send own change']) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').click());
      await expect(popup.getByRole('checkbox', box).check(), box).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    }
  });

  it.skipIf(!installed)('fails a check whose popup tab closes before its click goes out, while a cover blocks it or it stays disabled', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open covered').click());
    await expect(popup.getByRole('checkbox', 'Covered').check()).rejects.toMatchObject(covered);
    for (const box of [(screen: Screen) => screen.getByRole('checkbox', 'Disabled'), (screen: Screen) => screen.getByText('Disabled')]) {
      const shown = await session.waitForScreen(() => session.screen.getByRole('button', 'Open disabled').click());
      await expect(box(shown).check()).rejects.toMatchObject(disabled);
    }
  });

  it.skipIf(!installed)('treats a mouse click at a point that closes its own popup tab, on the click or on the press, as done', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (const point of [{ x: 50, y: 20 }, { x: 50, y: 60 }]) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open pointer').click());
      await expect(popup.tapAt(point), `${point.y}`).resolves.toBeUndefined();
      // A click that the page closes after can resolve before the tab is gone.
      await expect.poll(async () => (await session.screens()).length, { message: `${point.y}` }).toBe(1);
    }
  });

  it.skipIf(!installed || name === 'chromium')('removes the change listener a check adds as soon as the check fails', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/cleanup');
    await expect(session.screen.getByRole('checkbox', 'Turns').check({ timeout: 30_000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    const listeners = await session.screen.evaluate(() => {
      const page = window as unknown as { during: number; changeListeners: () => number };
      return { during: page.during, after: page.changeListeners() };
    });
    expect(listeners).toEqual({ during: 1, after: 0 });
  });
});

describe('a popup tab a checkbox in an out-of-process frame closes', () => {
  // The popup and its frame are on two sites, so a browser that isolates sites runs the frame in another process,
  // whose session can go before the popup's.
  const server = createServer((request, response) => {
    const port = request.socket.localPort;
    const pages: Readonly<Record<string, string>> = {
      '/opener': `<!doctype html><button onclick="window.open('/framed', '_blank')">Open framed</button>`,
      '/framed': `<!doctype html><iframe src="http://localhost:${port}/box"></iframe>`,
      '/box': `<!doctype html>
        <label><input type="checkbox" onchange="top.close()">Framed done</label>
        <label><input type="checkbox" onclick="event.preventDefault(); top.close()">Framed refuse</label>`,
    };
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(pages[request.url ?? '/'] ?? 'not found');
  });

  let chrome: RemoteChrome;
  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome(['--site-per-process']);
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint } }), { app: { url: `http://127.0.0.1:${address.port}` } });
  }, 60_000);

  afterAll(async () => {
    try {
      await prepared?.dispose();
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats a check whose change closes the popup tab from the frame as done, and fails one whose box refuses the click', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/opener');
    for (let run = 0; run < 5; run += 1) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open framed').click());
      await expect(popup.frameLocator('iframe').getByRole('checkbox', 'Framed done').check(), `run ${run}`).resolves.toBeUndefined();
      expect(await session.screens(), `run ${run}`).toHaveLength(1);
    }
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open framed').click());
    await expect(popup.frameLocator('iframe').getByRole('checkbox', 'Framed refuse').check()).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  }, 60_000);
});

describe('a browser that goes away while a check waits for its box', () => {
  let chrome: RemoteChrome;
  const server = createServer((request, response) => {
    // The box's click asks for the browser to go, as a crash or a dropped connection takes it.
    if (request.url === '/gone') void closeRemoteChrome(chrome);
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><label><input type="checkbox" onclick="event.preventDefault(); fetch('/gone')">Gone</label>`);
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    chrome = await launchRemoteChrome();
    prepared = prepare(web({ connect: { cdpEndpoint: () => chrome.endpoint } }), { app: { url: `http://127.0.0.1:${address.port}` } });
  }, 60_000);

  afterAll(async () => {
    try {
      await prepared?.dispose();
      if (chrome !== undefined) await closeRemoteChrome(chrome);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails a check with the error of the lost browser, not as a box that did not change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    // The browser can go while the click is sent or while the box is read next: either error says the tab closed.
    await expect(session.screen.getByRole('checkbox', 'Gone').check()).rejects.toMatchObject({
      message: expect.stringContaining('the tab closed'),
    });
  }, 60_000);
});

describe.each(BROWSERS.filter(({ name }) => name !== 'chromium'))('a $name browser that goes away while a check waits for its box', ({ name, installed }) => {
  // The directory the browser's processes run from, wherever Playwright installed the browser. WebKit's launch script
  // runs it from the directory with links resolved.
  const directory = path.dirname((name === 'firefox' ? firefox : webkit).executablePath());
  const homes = existsSync(directory) ? [directory, realpathSync(directory)] : [directory];
  let killed = 0;
  const server = createServer((request, response) => {
    // The box's click asks for the browser to go, as a crash takes it: the processes of the browser under this test's
    // own process are killed.
    if (request.url === '/gone') {
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command=']).toString().split('\n').map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row)).filter((row) => row !== null);
      const ours = new Set([process.pid]);
      for (let grown = true; grown;) {
        grown = false;
        for (const [, pid, parent] of rows) {
          if (ours.has(Number(parent)) && !ours.has(Number(pid))) {
            ours.add(Number(pid));
            grown = true;
          }
        }
      }
      for (const [, pid, , command] of rows) {
        if (!ours.has(Number(pid)) || !homes.some((home) => command?.startsWith(home) === true)) continue;
        try {
          process.kill(Number(pid), 'SIGKILL');
          killed += 1;
        } catch (cause) {
          // A child process can exit between the listing and its kill, as the parent killed before it takes it along.
          if (!(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH')) throw cause;
        }
      }
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><label><input type="checkbox" onclick="event.preventDefault(); fetch('/gone')">Gone</label>`);
  });

  let prepared: PreparedEngine<ReturnType<typeof web>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    if (installed) prepared = prepare(web({ browser: name }), { app: { url: `http://127.0.0.1:${address.port}` } });
  });

  afterAll(async () => {
    try {
      await prepared?.dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // The browser's processes are found with `ps`, which Windows does not have.
  it.skipIf(!installed || process.platform === 'win32')('fails a check with the error of the lost browser, not as a box that did not change', async () => {
    await using session = await launch(prepared);
    await session.screen.navigate('/');
    // The browser can go while the click is sent or while the box is read next: either call fails as Playwright's.
    await expect(session.screen.getByRole('checkbox', 'Gone').check()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Target page, context or browser has been closed'),
    });
    expect(killed).toBeGreaterThan(0);
  }, 60_000);
});
