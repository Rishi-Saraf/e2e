import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

/** The page's document, as far as these tests read it: the project compiles without the DOM library. */
interface PageGlobals {
  readonly document: { readonly title: string; querySelector(selector: string): { readonly type: string } | null };
}

/** What a rejected step threw, for checking its code. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined, (error: unknown) => error);
}

test.describe('app.open', () => {
  test('launches the app once, for the calls that read it after, made together', async ({ app, context, screen }) => {
    await app.open();
    const [title, mainPid, url] = await Promise.all([
      screen.evaluate(() => (globalThis as unknown as PageGlobals).document.title),
      app.evaluate(() => process.pid),
      screen.url(),
    ]);
    expect(title).toBe('Sign In');
    expect(url).toMatch(/index\.html$/);
    expect(await app.evaluate(() => process.pid)).toBe(mainPid);
    expect(await context.screens()).toHaveLength(1);
  });

  test('gives the test its data directory before the app runs, and launches on what it put there', async ({ app }) => {
    expect(existsSync(app.userDataDir)).toBe(true);
    writeFileSync(path.join(app.userDataDir, 'seeded'), 'by the test');
    await app.open();
    const read = await app.evaluate(({ app: main }) => {
      const fs = process.getBuiltinModule('node:fs');
      const file = process.getBuiltinModule('node:path').join(main.getPath('userData'), 'seeded');
      return fs.readFileSync(file, 'utf8');
    });
    expect(read).toBe('by the test');
  });

  test('adds arguments and variables of the test\'s own, for one launch only', async ({ app, screen }) => {
    const launched = (): Promise<{ readonly args: readonly string[]; readonly mode: string | undefined }> =>
      app.evaluate(() => ({ args: process.argv.filter((argument) => argument.startsWith('--greeting=') || argument === '--per-test'), mode: process.env['TESTBED_MODE'] }));
    await app.open({ launchArguments: ['--per-test'], env: { TESTBED_MODE: 'per-test' } });
    await expect(screen.getByRole('heading', 'Hello from e2e')).toBeVisible();
    // After the target's own arguments, and over the engine's `env`, which is still there.
    expect(await launched()).toEqual({ args: ['--greeting=Hello from e2e', '--per-test'], mode: 'per-test' });
    expect(await app.evaluate(() => process.env['E2E_ELECTRON_HIDDEN'])).toBeDefined();
    await app.close();
    await app.open();
    expect(await launched()).toEqual({ args: ['--greeting=Hello from e2e'], mode: undefined });
  });

  test('starts the app\'s process in the directory the test names', async ({ app }) => {
    await app.open({ cwd: 'app' });
    expect(await app.evaluate(() => process.cwd())).toMatch(/electron-testbed[\\/]app$/);
  });

  test('starts the next test without them', async ({ app, screen }) => {
    await app.open();
    await expect(screen.getByRole('heading', 'Hello from e2e')).toBeVisible();
    expect(await app.evaluate(() => process.env['TESTBED_MODE'] ?? null)).toBeNull();
  });

  test('refuses an argument the engine owns, a variable it never sets, and an option it does not know', async ({ app }) => {
    expect(await failure(app.open({ launchArguments: ['--user-data-dir=/tmp/elsewhere'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('app.open({ launchArguments })') });
    expect(await failure(app.open({ launchArguments: ['-user-data-dir=/tmp/elsewhere'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--user-data-dir') });
    expect(await failure(app.open({ launchArguments: ['--inspect-port=9229'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--inspect-port') });
    expect(await failure(app.open({ launchArguments: ['--inspect-brk-node'] }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('--inspect-brk-node') });
    expect(await failure(app.open({ env: { TOKEN: credentials.user('ada').password as never } }))).toMatchObject({ code: 'POLICY_DENIED' });
    expect(await failure(app.open({ env: { NODE_OPTIONS: '--inspect' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(app.open({ env: { 'NODE_OPTIONS=--inspect': '1' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(app.open({ env: { '': '1' } }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(app.open({ cwd: 'no-such-directory' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('not a directory') });
    expect(await failure(app.open({ headless: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

test.describe('the app not running', () => {
  test('refuses screen reads before app.open()', async ({ screen }) => {
    expect(await failure(screen.url())).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('the app is not running: open it with app.open()') });
    expect(await failure(screen.navigate('/orders'))).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });
});

test.describe('screen.keyboard and a window\'s page', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('waits for the previous page in the window history', async ({ app, screen }) => {
    const first = await screen.url();
    await app.evaluate(() => (globalThis as unknown as { testbedOpen: (page: string) => Promise<void> }).testbedOpen('controls.html'));
    expect(await screen.url()).toMatch(/controls\.html$/);
    await screen.back();
    expect(await screen.url()).toBe(first);
    expect(await screen.title()).toBe('Sign In');
  });

  test('types and presses into whatever holds focus, with a held modifier', async ({ screen }) => {
    const username = screen.getByRole('textbox', 'Username');
    await username.focus();
    await screen.keyboard.type('ada');
    await expect(username).toHaveValue('ada');
    await screen.keyboard.down('Shift');
    await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.up('Shift');
    await screen.keyboard.press('Backspace');
    await expect(username).toHaveValue('ad');
    await screen.keyboard.press('ControlOrMeta+A');
    await screen.keyboard.insertText('grace');
    await expect(username).toHaveValue('grace');
    // A chord with a modifier the test holds leaves it held: the next arrow still selects.
    await username.fill('ada');
    await screen.keyboard.down('Shift');
    await screen.keyboard.press('Shift+ArrowLeft');
    await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.up('Shift');
    await screen.keyboard.press('Backspace');
    await expect(username).toHaveValue('a');
    expect(await failure(screen.keyboard.down('NoSuchKey'))).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(await failure(screen.keyboard.type(credentials.user('ada').password as never))).toMatchObject({ code: 'POLICY_DENIED' });
  });

  test('carries held keys and mouse buttons across windows, and releases them on up or window close', async ({ context, screen }) => {
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await expect(expect(settings).toHaveClass(screen.locator('body'), 'home')).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    const watchPointer = (window: typeof screen): Promise<void> =>
      window.evaluate(() => {
        const win = globalThis as unknown as {
          addEventListener(type: string, fn: (event: { buttons: number; shiftKey: boolean }) => void): void;
          lastMove?: [number, boolean];
          lastWheel?: [number, boolean];
        };
        win.addEventListener('mousemove', (event) => {
          win.lastMove = [event.buttons, event.shiftKey];
        });
        win.addEventListener('wheel', (event) => {
          win.lastWheel = [event.buttons, event.shiftKey];
        });
      });
    await watchPointer(screen);
    await watchPointer(settings);

    await screen.activate();
    await screen.mouse.move(400, 20);
    await screen.mouse.down();
    const username = screen.getByRole('textbox', 'Username');
    await username.focus();
    await screen.keyboard.type('abc');
    await screen.keyboard.down('Shift');

    await settings.activate();
    await settings.mouse.move(40, 20);
    await settings.mouse.wheel(0, 30);
    await expect.poll(() => settings.evaluate(() => [(globalThis as { lastMove?: [number, boolean] }).lastMove, (globalThis as { lastWheel?: [number, boolean] }).lastWheel])).toEqual([
      [1, true],
      [1, true],
    ]);
    await settings.keyboard.up('Shift');
    await settings.mouse.up();

    await screen.activate();
    await screen.keyboard.press('ArrowLeft');
    await screen.keyboard.press('Backspace');
    await screen.mouse.move(420, 20);
    await expect(username).toHaveValue('ac');
    expect(await screen.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    await settings.activate();
    await settings.keyboard.down('Shift');
    await settings.mouse.down();
    await settings.close();
    await screen.mouse.move(430, 20);
    expect(await screen.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // Presses queued behind delayed typing on a window that closes before they run reject without leaving input held.
    const reopened = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    const slowTyping = failure(reopened.keyboard.type('abcdefghij', { delay: 120 }));
    const queuedShift = failure(reopened.keyboard.down('Shift'));
    const queuedMouse = failure(reopened.mouse.down());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await reopened.close();
    expect(await slowTyping).toBeDefined();
    expect(await queuedShift).toBeDefined();
    expect(await queuedMouse).toBeDefined();
    await screen.mouse.move(440, 20);
    expect(await screen.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // Releases queued on a closing window reject and still release, as one keyboard and mouse would.
    const closingForUp = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await screen.activate();
    await screen.keyboard.down('Shift');
    await screen.mouse.down();
    await closingForUp.activate();
    const slowTypingForUp = failure(closingForUp.keyboard.type('abcdefghij', { delay: 120 }));
    const rejectedShiftUp = failure(closingForUp.keyboard.up('Shift'));
    const rejectedMouseUp = failure(closingForUp.mouse.up());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await closingForUp.close();
    expect(await slowTypingForUp).toBeDefined();
    expect(await rejectedShiftUp).toBeDefined();
    expect(await rejectedMouseUp).toBeDefined();
    await screen.mouse.move(450, 20);
    expect(await screen.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);

    // If the window that held input also closes before a pending release on another window rejects, nothing revives.
    const holder = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await screen.activate();
    const releaser = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await holder.activate();
    await holder.keyboard.down('Shift');
    await holder.mouse.down();
    await releaser.activate();
    const slowReleaser = failure(releaser.keyboard.type('abcdefghij', { delay: 120 }));
    const doomedShiftUp = failure(releaser.keyboard.up('Shift'));
    const doomedMouseUp = failure(releaser.mouse.up());
    await new Promise((resolve) => setTimeout(resolve, 40));
    await holder.close();
    await releaser.close();
    await Promise.all([slowReleaser, doomedShiftUp, doomedMouseUp]);
    await screen.activate();
    await screen.mouse.move(460, 20);
    expect(await screen.evaluate(() => (globalThis as { lastMove?: [number, boolean] }).lastMove)).toEqual([0, false]);
  });

  test('runs code in the screen\'s page, with its argument and its own error', async ({ screen }) => {
    expect(await screen.isActive()).toBe(true);
    expect(await screen.evaluate(() => (globalThis as unknown as PageGlobals).document.title)).toBe('Sign In');
    expect(await screen.evaluate((name: string) => (globalThis as unknown as PageGlobals).document.querySelector(`[name=${name}]`)?.type, 'password')).toBe('password');
    expect(await screen.evaluate(async () => await Promise.resolve({ nested: [1, 2] }))).toEqual({ nested: [1, 2] });
    expect(await failure(screen.evaluate(() => { throw new Error('from the page'); }))).toMatchObject({ code: 'EVALUATE_FAILED', message: expect.stringContaining('from the page') });
    expect(await failure(screen.evaluate((held: unknown) => held, { nested: [credentials.user('ada').password] }))).toMatchObject({ code: 'POLICY_DENIED' });
    // An argument JSON would change (Infinity becomes null) is refused rather than sent changed.
    expect(await failure(screen.evaluate((held: unknown) => held, { v: Number.POSITIVE_INFINITY }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // What comes back is plain data, as from the main process: a bigint as its digits, a function left out.
    expect(await screen.evaluate(() => ({ big: 10n, run: () => 1, kept: 'yes' }))).toEqual({ big: '10', kept: 'yes' });
    // The new document is there when reload() resolves: what the old one held is gone, with no wait.
    await screen.evaluate(() => {
      (globalThis as { marked?: boolean }).marked = true;
    });
    await screen.reload({ timeout: 60_000 });
    expect(await screen.evaluate(() => (globalThis as { marked?: boolean }).marked ?? null)).toBeNull();
    expect(await screen.evaluate(() => (globalThis as unknown as { document: { readyState: string } }).document.readyState)).toBe('complete');
  });

  test('moves, presses, and scrolls with the mouse where the test points it', async ({ screen }) => {
    const box = await screen.getByRole('button', 'Add one').boundingBox();
    if (box === null) throw new Error('the button has no box');
    await screen.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await screen.mouse.down();
    await screen.mouse.up();
    await expect(screen.getByTestId('count')).toHaveText('1');
    // A right press is no click.
    await screen.mouse.down({ button: 'right' });
    await screen.mouse.up({ button: 'right' });
    await expect(screen.getByTestId('count')).toHaveText('1');
    const scrolled = (): Promise<number> => screen.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY);
    const before = await scrolled();
    await screen.mouse.wheel(0, 200);
    await expect.poll(scrolled).toBeGreaterThan(before);
    expect(await failure(screen.mouse.move(Number.NaN, 0))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(screen.mouse.down({ button: 'side' as never }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

test.describe('expect(screen) and the fixture\'s waits', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('waits for the screen\'s URL and title, and says what it saw when they never come', async ({ app, screen }) => {
    const here = await screen.url();
    const controls = here.replace(/index\.html$/, 'controls.html');
    await expect(screen).toHaveURL(/app\/index\.html$/);
    await expect(screen).toHaveURL(here);
    await expect(screen).not.toHaveURL(controls);
    // A string with a scheme and no host is the URL it parses to alone, never a path under the window's own.
    await expect(screen).not.toHaveURL('file:index.html');
    await expect(screen).toHaveURL(/APP\/INDEX\.HTML$/, { ignoreCase: true });
    await expect(screen).not.toHaveURL(/APP\/INDEX\.HTML$/);
    // A RegExp of another realm is one too.
    await expect(screen).toHaveURL(runInNewContext('/index\\.html$/') as RegExp);
    await expect(screen).toHaveTitle('Sign In');
    // A string is the whole title, not a part of it.
    await expect(screen).not.toHaveTitle('Sign');
    await expect(screen).not.toHaveTitle('Controls');
    // The title stays, so its negation fails at the deadline rather than on a read the deadline cut short.
    expect(await failure(expect(screen).not.toHaveTitle('Sign In', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Sign In"') });
    // The wait goes on through the page load, to the absolute URL it names.
    const opened = app.evaluate(() => (globalThis as unknown as { testbedOpen: (page: string) => Promise<void> }).testbedOpen('controls.html'));
    await screen.waitForURL(controls);
    await opened;
    await expect(screen).toHaveTitle(/^Contr/);
    expect(await failure(expect(screen).toHaveTitle('Sign In', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Controls"') });
    expect(await failure(screen.waitForURL(here, { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('controls.html') });
  });

  test('refuses a URL with nothing to resolve against, and an option it does not take', async ({ screen }) => {
    // An Electron app has no base URL, and the window's own moves with the wait.
    for (const relative of ['index.html', 'sub/page.html', '/index.html', '']) {
      expect(await failure(expect(screen).toHaveURL(relative))).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('absolute URL') });
      expect(await failure(screen.waitForURL(relative))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(await failure(expect(screen).toHaveURL(/x/, { ignoreCase: 'yes' } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(screen.waitForURL(/x/, { ignoreCase: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(expect(screen).toHaveTitle('x', { ignoreCase: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  test('reads the OS window\'s title for a document with none', async ({ app, context }) => {
    await app.evaluate(({ BrowserWindow }) => {
      const untitled = new BrowserWindow({ show: false, title: 'Inspector' });
      untitled.on('page-title-updated', (event) => event.preventDefault());
      void untitled.loadURL('data:text/html,<h1>No title</h1>');
    });
    const inspector = await context.waitForScreen({ title: 'Inspector' });
    await expect(inspector).toHaveTitle('Inspector');
  });

  test('waits for the OS window\'s title when the main process answers late', async ({ app, context }) => {
    await app.evaluate(({ BrowserWindow }) => {
      const untitled = new BrowserWindow({ show: false, title: 'Inspector' });
      untitled.on('page-title-updated', (event) => event.preventDefault());
      const getTitle = untitled.getTitle.bind(untitled);
      let slow = false;
      (globalThis as unknown as { slowTitleOnce: () => void }).slowTitleOnce = () => {
        slow = true;
      };
      untitled.getTitle = () => {
        if (slow) {
          slow = false;
          const until = Date.now() + 1500;
          while (Date.now() < until);
        }
        return getTitle();
      };
      void untitled.loadURL('data:text/html,<h1>No title</h1>');
    });
    const inspector = await context.waitForScreen({ title: 'Inspector' });
    await app.evaluate(() => (globalThis as unknown as { slowTitleOnce: () => void }).slowTitleOnce());
    // The main process answers after a second and a half: until then the window has no title to compare, not an empty one.
    expect(await failure(expect(inspector).not.toHaveTitle('Inspector', { timeout: 3000 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: title "Inspector"') });
  });

  test('keeps a pending title assertion on its screen when another window becomes active', async ({ app, context, screen }) => {
    await app.evaluate(({ BrowserWindow }) => {
      void new BrowserWindow({ show: false, title: 'Secondary' }).loadURL('data:text/html,<title>Secondary</title>');
    });
    const secondary = await context.waitForScreen({ title: 'Secondary' });
    // The first window's title takes 800 ms to read, and is the one asked for.
    await screen.evaluate(() => {
      Object.defineProperty((globalThis as unknown as { document: object }).document, 'title', {
        get: () => {
          const until = Date.now() + 800;
          while (Date.now() < until);
          return 'Late Primary';
        },
      });
    });
    const waiting = expect(screen).toHaveTitle('Late Primary', { timeout: 3000 });
    await secondary.activate();
    await waiting;
    await expect(secondary).toHaveTitle('Secondary');
  });

  test('reads a second screen without waiting for the first renderer', async ({ app, context, screen }) => {
    await app.evaluate(({ BrowserWindow }) => {
      void new BrowserWindow({ show: false, title: 'Secondary' }).loadURL('data:text/html,<title>Secondary</title>');
    });
    const secondary = await context.waitForScreen({ title: 'Secondary' });
    // The first window's title takes longer to read than the whole assertion may take.
    await screen.evaluate(() => {
      Object.defineProperty((globalThis as unknown as { document: object }).document, 'title', {
        get: () => {
          const until = Date.now() + 3000;
          while (Date.now() < until);
          return 'Slow Primary';
        },
      });
    });
    await expect(secondary).toHaveTitle('Secondary', { timeout: 1500 });
  });

  test('fails a URL assertion after an unanswered dialog', async ({ screen }) => {
    await screen.evaluate(() => {
      setTimeout(() => (globalThis as unknown as { confirm(message: string): boolean }).confirm('Sure?'), 0);
    });
    await expect.poll(async () => String(await failure(expect(screen).toHaveURL(/index\.html$/)))).toContain('unhandled confirm dialog: Sure?');
    await expect(screen).toHaveURL(/index\.html$/);
  });

  test('waits through the window closing while the app opens another', async ({ app, screen }) => {
    // When the last window closes, the next window becomes the first screen.
    const waiting = screen.waitForURL(/controls\.html$/, { timeout: 5000 });
    await app.evaluate(({ app: main, BrowserWindow }) => {
      main.removeAllListeners('window-all-closed');
      BrowserWindow.getAllWindows()[0]?.close();
      setTimeout(() => {
        void new BrowserWindow({ show: false });
        void (globalThis as unknown as { testbedOpen(page: string): Promise<void> }).testbedOpen('controls.html');
      }, 300);
    });
    await waiting;
  });

  test('fails a wait on a dialog that opens under it', async ({ screen }) => {
    const started = Date.now();
    const waiting = failure(expect(screen).toHaveTitle('Never', { timeout: 10_000 }));
    await screen.evaluate(() => {
      setTimeout(() => (globalThis as unknown as { confirm(message: string): boolean }).confirm('Later?'), 0);
    });
    expect(String(await waiting)).toContain('unhandled confirm dialog: Later?');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('says a crashed window\'s title and classes cannot be read, and reads the title again once the app reloads it', async ({ app, screen }) => {
    const started = Date.now();
    const waiting = failure(expect(screen).not.toHaveTitle('Sign In', { timeout: 20_000 }));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());
    // The crash ends the wait that was running, and one that starts after it, each after a moment for a reload.
    expect(await waiting).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    expect(await failure(expect(screen).toHaveTitle('Sign In', { timeout: 20_000 }))).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    expect(Date.now() - started).toBeLessThan(10_000);
    // A class read goes through the same wait, and ends the same way.
    expect(await failure(expect(screen).toHaveClass(screen.locator('body'), 'x', { timeout: 20_000 }))).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('renderer crashed') });
    // Reloaded, as the error says to: the wait goes on to the page that loads.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.reload());
    await expect(screen).toHaveTitle('Sign In', { timeout: 5000 });
  });

  test('fails on a dialog that opens while the title is read', async ({ screen }) => {
    await screen.evaluate(() => {
      const page = globalThis as unknown as { document: object; Document: { prototype: object }; confirm(message: string): boolean };
      const real = Object.getOwnPropertyDescriptor(page.Document.prototype, 'title');
      let asked = false;
      Object.defineProperty(page.document, 'title', {
        configurable: true,
        get() {
          if (!asked) {
            asked = true;
            page.confirm('During title read?');
          }
          return real?.get?.call(page.document) as string;
        },
      });
    });
    // The title is the one asked for, and the dialog its read opened is still this step's failure.
    expect(String(await failure(expect(screen).toHaveTitle('Sign In')))).toContain('unhandled confirm dialog: During title read?');
  });

  test('ends a wait at once when the app quits under it', async ({ app, screen }) => {
    const started = Date.now();
    const waiting = failure(screen.waitForURL(/never\.html$/, { timeout: 20_000 }));
    await failure(app.evaluate(({ app: main }) => main.quit()));
    expect(await waiting).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('ends a popup URL wait and rejects title reads when the app quits', async ({ app, context, screen }) => {
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    const waiting = failure(popup.waitForURL(/never\.html$/, { timeout: 20_000 }));
    await failure(app.evaluate(({ app: main }) => main.quit()));
    expect(await waiting).toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(await context.screens()).toHaveLength(0);
    expect(await screen.isClosed()).toBe(true);
    expect(await failure(screen.title())).toMatchObject({ code: 'APP_NOT_OPEN', message: expect.stringContaining('quit on its own') });
    expect(await failure(popup.title())).toMatchObject({ code: 'APP_NOT_OPEN' });
    await app.open();
    expect(await screen.title()).toBe('Sign In');
    expect(await failure(popup.title())).toMatchObject({ code: 'ACTION_FAILED' });
  });

  test('waits for an element\'s class', async ({ app, screen }) => {
    await app.evaluate(() => (globalThis as unknown as { testbedOpen: (page: string) => Promise<void> }).testbedOpen('controls.html'));
    await expect(screen.getByRole('heading', 'Controls')).toBeVisible();
    const scan = screen.getByTestId('glyph-button');
    await expect(screen).toHaveClass(screen.locator('i.glyph'), 'glyph');
    await expect(screen).toHaveClass(screen.locator('i.glyph'), /^gly/);
    await expect(screen).not.toHaveClass(scan, 'glyph');
    // An element with no class attribute has no class list, which the empty one does not match.
    expect(await failure(expect(screen).toHaveClass(scan, '', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: no class attribute') });
    // It polls: the page sets the class a moment later.
    await screen.evaluate(() => {
      const page = globalThis as unknown as { document: { querySelector(selector: string): { className: string } } };
      setTimeout(() => {
        page.document.querySelector('[data-testid="glyph-button"]').className = 'dimmed  busy';
      }, 200);
    });
    await expect(screen).toHaveClass(scan, 'dimmed busy');
    // A string is the whole class list, not one of its classes.
    await expect(screen).not.toHaveClass(scan, 'dimmed');
    // A node that never comes is the assertion's failure; several are the locator's.
    expect(await failure(expect(screen).toHaveClass(screen.locator('.no-such'), 'x', { timeout: 300 }))).toMatchObject({ code: 'ASSERTION_FAILED', message: expect.stringContaining('observed: no node') });
    expect(await failure(expect(screen).toHaveClass(screen.locator('button'), 'x'))).toMatchObject({ code: 'LOCATOR_AMBIGUOUS' });
  });
});
