/**
 * Launching and quitting real apps: the shapes of app that a launcher which
 * waits on every window, or on the main process's inspector, cannot start.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { decodeSync } from '@swc/anyfiles-image';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCall, Screen, SemanticNode } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import { pressKey, sendWheel } from '../../src/actions.ts';
import { AppProcess, type AppEvents, type LaunchSetup } from '../../src/app-process.ts';
import { Budget, withBudget } from '../../src/budget.ts';
import type { Connection } from '../../src/cdp/connection.ts';
import { screenshotBytes, withPixels } from '../../src/capture.ts';
import { DevTools } from '../../src/devtools.ts';
import { electron } from '../../src/engine.ts';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';
import { locateIn, readWindow, selectorExpression } from '../../src/locate.ts';
import { resolveOptions } from '../../src/options.ts';
import { ElectronSurface } from '../../src/surface.ts';
import { Recorder } from '../../src/video.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { Windows, type AppWindow } from '../../src/windows.ts';
import { testSteps } from '../unit/helpers/steps.ts';
import { electronBinary } from './electron-binary.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Loaded</title><h1>Loaded</h1>')`;
/** Whether a window whose pixels a test reads is shown: Windows captures nothing of a hidden one, and Linux draws on a virtual display. Hidden on macOS, where a shown one would take the developer's screen. */
const SHOWN = process.platform !== 'darwin';
/**
 * How long a test keeps a window on screen before the app hides it. A window
 * hidden the moment it loaded can have drawn nothing yet, and a capture of
 * one sometimes never returns on Windows and Linux: a gap of its own, which
 * these tests leave out.
 */
const SHOWN_MS = 1000;
const directories: string[] = [];
const apps: AppProcess[] = [];
const surfaces: ElectronSurface[] = [];

/** What a launch reports, its log lines' text kept in `logs`. */
function appEvents(logs: string[]): AppEvents {
  return { log: (event) => void logs.push(event.text), navigated: () => undefined, versions: () => undefined };
}

/** A handle's surface, disposed after the test; a test hands it the app, windows, and dialogs it launched. */
function surfaceOver(): ElectronSurface {
  const surface = new ElectronSurface(resolveOptions({}), { projectRoot: tmpdir(), app: {}, executable: electronBinary(), env: {} });
  surfaces.push(surface);
  return surface;
}

interface Launched {
  readonly app: AppProcess;
  readonly windows: Windows;
  readonly dialogs: DialogRouter;
  /** What the dialogs left failed, as the handle's `onError` takes it. */
  readonly dialogErrors: Error[];
  readonly logs: string[];
  readonly directory: string;
  /** Launches; with `spentMs`, after the operation spent that much of its time, as a restart's quit does. */
  launch(timeoutMs?: number, signal?: AbortSignal, spentMs?: number): Promise<void>;
}

/** A main-script expression for a `data:` URL of `html`. Percent-encoding leaves nothing a double-quoted literal has to escape. */
const dataUrl = (html: string): string => `"data:text/html,${encodeURIComponent(html)}"`;

/** An app whose main script runs `body` once Electron is ready, with `electron`'s exports in scope. */
function appWith(body: string, launchArguments: readonly string[] = [], hidden = false, executable = electronBinary()): Launched {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-launch-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow, WebContentsView } = require('electron');\n${body}\n`);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'launch-test', main: 'main.js' }));
  const windows = new Windows();
  const dialogErrors: Error[] = [];
  const dialogs = new DialogRouter((error) => void dialogErrors.push(error));
  const app = new AppProcess(resolveOptions({}), windows, dialogs);
  apps.push(app);
  const logs: string[] = [];
  const events = appEvents(logs);
  const setup: LaunchSetup = { executable, projectRoot: directory, app: { appPath: '.', launchArguments }, env: process.env, userDataDir: path.join(directory, 'data'), events, hidden };
  return {
    app,
    windows,
    dialogs,
    dialogErrors,
    logs,
    directory,
    launch: async (timeoutMs = 20_000, signal = new AbortController().signal, spentMs) => {
      const operation = { signal, timeoutMs, origin: 'test' } satisfies EngineCall;
      if (spentMs === undefined) return await app.launch(setup, operation);
      const budget = new Budget(operation, 'app.open');
      await new Promise((resolve) => setTimeout(resolve, spentMs));
      await app.launch(setup, operation, budget);
    },
  };
}

/** The processes started from an app's directory that are still alive. */
function processesOf(directory: string): string[] {
  if (process.platform === 'win32') return [];
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(directory));
}

async function gone(directory: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (processesOf(directory).length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

afterEach(async () => {
  for (const surface of surfaces.splice(0)) await surface.dispose({ signal: new AbortController().signal });
  for (const app of apps.splice(0)) await app.quit({ timeoutMs: 1000 }, 1000);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('launch', () => {
  it('opens an app beside a window that loads nothing, which is no window to read', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); ${LOADED}; });`);
    await launch();
    expect(windows.open()).toHaveLength(1);
    expect(await windows.require().page.title()).toBe('Loaded');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length, undefined)).toBe(2);
  });

  it('lists a <webview> guest as a window of its own', async () => {
    const page = `<title>Host</title><webview src="data:text/html,<title>Guest</title>"></webview>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${dataUrl(page)}));`);
    await launch();
    // A window is listed once it starts loading, before its document has a title.
    await expect.poll(() => Promise.all(windows.open().map((window) => window.page.title()))).toEqual(['Host', 'Guest']);
  });

  it('names the OS window of a window\'s own page, and none for a view inside it, which a native key would miss', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => {
      const window = new BrowserWindow({ show: false });
      const view = new WebContentsView();
      window.contentView.addChildView(view);
      window.loadURL(${dataUrl('<title>Host</title>')});
      view.webContents.loadURL(${dataUrl('<title>View</title>')});
    });`);
    await launch();
    await expect.poll(() => Promise.all(windows.open().map((window) => window.page.title()))).toEqual(expect.arrayContaining(['Host', 'View']));
    const ids = Object.fromEntries(await Promise.all(windows.open().map(async (window) => [await window.page.title(), await app.osWindowId(window.page)] as const)));
    expect(ids['Host']).toMatch(/^\d+$/);
    expect(ids['View']).toBeUndefined();
  });

  it('opens an app with a view that loads nothing', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => { const window = new BrowserWindow({ show: false }); window.contentView.addChildView(new WebContentsView()); window.loadURL('data:text/html,<title>Loaded</title>'); });`);
    await launch();
    expect(windows.open()).toHaveLength(1);
  });

  it('waits for a window that loads its page late, and makes a blank one a window once it loads', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { const late = new BrowserWindow({ show: false }); setTimeout(() => late.loadURL('data:text/html,<title>Late</title>'), 700); globalThis.late = late; });`);
    await launch();
    expect(await windows.require().page.title()).toBe('Late');
    await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
    await expect.poll(() => windows.open().length).toBe(2);
  });

  it('waits for a first page its server is slow to send', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => setTimeout(() => response.end('<title>Slow</title><h1>Slow</h1>'), 800));
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await launch();
    const { page } = windows.require();
    const { result } = await page.session.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    expect(result.value).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(await page.title()).toBe('Slow');
  });

  it('opens on the window that loads when the first one closes before it ever does', async () => {
    const { windows, launch } = appWith(`app.on('window-all-closed', () => {}); app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.write('<title>Splash</title><p>partial'); });
      server.listen(0, '127.0.0.1', () => {
        const splash = new BrowserWindow({ show: false });
        splash.loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => {});
        setTimeout(() => splash.destroy(), 600);
        setTimeout(() => { ${LOADED}; }, 900);
      });
    });`);
    await launch(5000);
    expect(await windows.require().page.title()).toBe('Loaded');
  });

  it('reads the window that loaded, not a first one still on its way', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.write('<title>Splash</title><p>partial'); });
      server.listen(0, '127.0.0.1', () => {
        new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => {});
        setTimeout(() => { ${LOADED}; }, 500);
      });
    });`);
    await launch(5000);
    expect(windows.open()).toHaveLength(2);
    expect(await windows.require().page.title()).toBe('Loaded');
    // The window the launch ended on is the first one, the one a test's `screen` stays on, not the one registered first.
    expect(windows.first()).toBe(windows.require());
  });

  it('quotes a last stderr line that has no newline', async () => {
    const { launch } = appWith(`process.stderr.write('license failure'); process.exit(3);`);
    expect(String(await launch().then(() => undefined, (error: unknown) => error))).toMatch(/\(with exit code 3\)\. The app wrote to stderr:\n(.*\n)*license failure$/);
  });

  it('sees the app quit when its last stderr write had no newline, before the inspector says it waits', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => { process.stderr.write('bye'); app.exit(4); });`);
    const started = Date.now();
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(String(failure)).toMatch(/the app quit before it opened a window \(with exit code 4\)\. The app wrote to stderr:\n(.*\n)*bye$/);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await gone(directory)).toBe(true);
  });

  it('quotes no part of a long stderr line, which could cut a secret that holds white space', async () => {
    const { launch } = appWith(`process.stderr.write('short line\\n' + 'x'.repeat(498) + ' secret value ' + 'y'.repeat(5000) + '\\n'); process.exit(3);`);
    const message = String(await launch().then(() => undefined, (error: unknown) => error));
    expect(message).toContain('short line\n(a line of 5512 characters)');
    expect(message).not.toMatch(/x{2}|secret/);
    expect(message.length).toBeLessThan(2000);
  });

  it('says how the app ended, with what it wrote to stderr, when it quits before a window', async () => {
    const { directory, launch } = appWith(`console.error('license check failed'); process.exit(3);`);
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE' });
    expect(String(failure)).toMatch(/the app quit before it opened a window \(with exit code 3\)\. The app wrote to stderr:\n(.*\n)*license check failed/);
    expect(await gone(directory)).toBe(true);
  });

  it('says a window that loaded nothing is why no window opened, and leaves no process', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }));`);
    const failure = await launch(2000).then(() => undefined, (error: unknown) => error);
    expect(String(failure)).toMatch(/opened no window that loaded a page within \d+ms: 1 window has loaded nothing yet/);
    expect(await gone(directory)).toBe(true);
  });

  it('says why a launch failed when the operation spent part of its time before it, as a restart\'s quit does', async () => {
    const { launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }));`);
    // The operation's signal ends with its time, as the runner's does; the quit before the launch spent 2 s of it, and what is left
    // after the launch keeps its own quit's share still lets a slow Windows runner see the window that loaded nothing.
    const failure = await launch(5500, AbortSignal.timeout(5500), 2000).then(() => undefined, (error: unknown) => error);
    expect(failure).not.toMatchObject({ code: 'CANCELLED' });
    expect(String(failure)).toMatch(/1 window has loaded nothing yet/);
  });

  it('reports why a launch failed within the operation\'s time, for an app whose main process is stuck', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); const until = Date.now() + 60_000; while (Date.now() < until); });`);
    const started = Date.now();
    const failure = await launch(8000, AbortSignal.timeout(8000)).then(() => undefined, (error: unknown) => error);
    // Its reasons and its quit fit in what the launch left, so the caller's own timeout never takes the failure's place.
    expect(Date.now() - started).toBeLessThan(8000);
    // The window is attached as it is created, when the engine's attach reached the app before it got stuck, and then it
    // is one that loaded nothing; else the stuck app never answers for it, and there is none.
    expect(String(failure)).toMatch(/the app opened no window (?:that loaded a page )?within \d+ms/);
    expect(await gone(directory)).toBe(true);
  });

  it('gives the first window nearly all of the launch\'s time, keeping only a moment to say why it failed', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => setTimeout(() => { ${LOADED}; }, 2500));`);
    await launch(4000);
    expect(windows.open()).toHaveLength(1);
  });

  it('starts no app when the operation spent all its time before the launch', async () => {
    const { directory, launch } = appWith(`require('node:fs').writeFileSync(require('node:path').join(__dirname, 'started'), '1'); app.whenReady().then(() => { ${LOADED}; });`);
    const failure = await launch(500, AbortSignal.timeout(5000), 700).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(existsSync(path.join(directory, 'started'))).toBe(false);
  });

  it('kills the whole app when its launch is cancelled', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ready'), '1'); });`);
    const cancel = new AbortController();
    const launching = launch(20_000, cancel.signal).then(() => undefined, (error: unknown) => error);
    await expect.poll(() => existsSync(path.join(directory, 'ready')), { timeout: 10_000 }).toBe(true);
    cancel.abort();
    expect(await launching).toMatchObject({ code: 'CANCELLED' });
    expect(await gone(directory)).toBe(true);
  });

  it('says the binary could not be started', async () => {
    const launched = appWith(`app.quit();`);
    const windows = new Windows();
    const app = new AppProcess(resolveOptions({}), windows, new DialogRouter());
    const events = appEvents([]);
    const setup: LaunchSetup = { executable: path.join(launched.directory, 'no-such-binary'), projectRoot: launched.directory, app: { appPath: '.' }, env: process.env, userDataDir: path.join(launched.directory, 'data'), events };
    const failure = await app.launch(setup, { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/could not launch .*no-such-binary with \.: spawn .* ENOENT/) });
  });
});

describe('quit', () => {
  it('quits the app through its own quit handlers, and kills one that refuses to go', async () => {
    const polite = appWith(`app.on('will-quit', () => require('node:fs').writeFileSync(require('node:path').join(__dirname, 'quit-handled'), '1')); app.whenReady().then(() => { ${LOADED}; });`);
    await polite.launch();
    await polite.app.quit({ timeoutMs: 5000 }, 5000);
    expect(processesOf(polite.directory)).toEqual([]);
    expect(() => execFileSync('ls', [path.join(polite.directory, 'quit-handled')])).not.toThrow();

    const stubborn = appWith(`app.on('before-quit', (event) => event.preventDefault()); app.whenReady().then(() => { ${LOADED}; });`);
    await stubborn.launch();
    const started = Date.now();
    await stubborn.app.quit({ timeoutMs: 5000 }, 300);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await gone(stubborn.directory)).toBe(true);
  });

  it('recognizes a quit veto registered after launch', async () => {
    const { app, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    await app.evaluate(({ app: main }) => {
      main.once('before-quit', (event) => event.preventDefault());
      main.quit();
    }, undefined);
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 2_000, origin: 'test' }, 'app.open');
    await budget.run(() => app.waitForPendingExit(budget));
    expect(app.running).toBe(true);
    expect(await app.evaluate(() => Reflect.get(globalThis, Symbol.for('e2e.quitting')), undefined)).toBe(false);
  });

  it('notices an app that quits on its own, and says how', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    await app.evaluate(({ app: main }) => void setTimeout(() => main.exit(4), 20), undefined);
    // The engine reports the app gone once its process has ended, and on Windows a process that called `app.exit()`
    // takes its time to: half a second on a CI runner, and over a second on a busy one. The default second is under that.
    await expect.poll(() => app.running, { timeout: 10_000 }).toBe(false);
    expect(windows.open()).toEqual([]);
    expect(app.notRunning().message).toMatch(/quit on its own with exit code 4/);
  });

  it('closes one window past its beforeunload guard', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Guarded</title><script>onbeforeunload = (event) => event.preventDefault()</script>'); });`);
    await launch();
    // Launch can finish when the first window loads, before the second installs its guard.
    await expect.poll(() => windows.open().filter(({ page }) => page.hasLoaded)).toHaveLength(2);
    const guarded = windows.open().find((window) => window.page.url().includes('Guarded'))!;
    // Chromium honours the guard only in a page its user has acted in; then an ordinary close is held back.
    await guarded.page.mouse.click(10, 10);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'Guarded')?.close(), undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(guarded.page.isClosed()).toBe(false);
    await app.closeWindow(guarded.page);
    expect(guarded.page.isClosed()).toBe(true);
    expect(windows.open()).toHaveLength(1);
  });

  it('does not reload past a beforeunload guard, and keeps the document', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Guarded</title><script>onbeforeunload = (event) => event.preventDefault()</script>'));`);
    await launch();
    await expect.poll(() => windows.open().length).toBe(1);
    const [guarded] = windows.open();
    // Electron cancels the unload with no JavaScript dialog unless the app handles will-prevent-unload, so nothing accepts it.
    await guarded!.page.mouse.click(10, 10);
    await guarded!.page.evaluateInPage('() => { globalThis.marker = 1; }', undefined);
    const reloaded = guarded!.page.reload().then(() => 'reloaded', () => 'closed');
    expect(await Promise.race([reloaded, new Promise((resolve) => setTimeout(() => resolve('held'), 1500))])).toBe('held');
    expect(await guarded!.page.evaluateInPage('() => globalThis.marker ?? null', undefined)).toBe(1);
  });
});

describe('windows', () => {
  it('goes back to the window that opened the one that closed, not the one shown before it', async () => {
    const { app, windows, launch } = appWith(`app.on('web-contents-created', (_event, contents) => contents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false } }))); app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const [first] = windows.open();
    await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
    await expect.poll(() => windows.open().length).toBe(2);
    const second = windows.open()[1]!;
    await first!.page.session.send('Runtime.evaluate', { expression: 'void window.open("data:text/html,<title>Popup</title>")', userGesture: true });
    await expect.poll(() => windows.open().length).toBe(3);
    const popup = windows.open()[2]!;
    windows.activate(second);
    windows.activate(popup);
    await app.closeWindow(popup.page);
    expect(windows.current()).toBe(first);
    // A window the main process opened has no opener: the one shown before it is next.
    windows.activate(second);
    await app.closeWindow(second.page);
    expect(windows.current()).toBe(first);
  });

  it('starts the app with the switches of app.launchArguments, Chromium\'s as well as its own', async () => {
    const { app, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`, ['--lang=de', '--no-update-check']);
    await launch();
    expect(await app.evaluate(({ app: main }) => [main.commandLine.getSwitchValue('lang'), process.argv.includes('--no-update-check')], undefined)).toEqual(['de', true]);
  });
});

describe('dialogs', () => {
  const ASKING = `new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Asking</title><script>setTimeout(() => { alert("Heads up"); document.title = String(confirm("Sure?")); }, 50)</script>')`;

  it('dismisses a dialog nothing answers, and reports it as an error event at once', async () => {
    const { windows, dialogErrors, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('false');
    expect(dialogErrors).toEqual([
      expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled alert dialog: Heads up; answer it with context\.onDialog/) }),
      expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) }),
    ]);
  });

  it('answers every dialog as the newest handler says, until it is removed', async () => {
    const { windows, dialogs, dialogErrors, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    dialogs.add('dismiss');
    const seen: string[] = [];
    const off = dialogs.add(async (dialog) => {
      seen.push(`${dialog.type}: ${dialog.message}`);
      await dialog.accept();
    });
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('true');
    expect(seen).toEqual(['alert: Heads up', 'confirm: Sure?']);
    off();
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'document.title = String(confirm("Again?"))' });
    expect(await windows.require().page.title()).toBe('false');
    expect(dialogErrors).toEqual([]);
  });

  it('dismisses a dialog its handler leaves open or throws on, and reports it as an error event', async () => {
    const { windows, dialogs, dialogErrors, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    const off = dialogs.add(() => undefined);
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('false');
    await dialogs.settled();
    expect(dialogErrors.at(0)).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/returned without calling accept or dismiss for alert dialog: Heads up/) });
    off();
    dialogs.add(() => {
      throw new Error('boom');
    });
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'document.title = String(confirm("Again?"))' });
    expect(await windows.require().page.title()).toBe('false');
    await dialogs.settled();
    expect(dialogErrors.at(-1)).toMatchObject({ code: 'ENGINE_FAILURE', message: 'dialog handler failed: boom' });
  });
});

it('reaches the main process of an app whose code runs for longer than connecting may take before it yields', async () => {
  // Past the 5 s the engine gives the inspector's socket to connect: the main process answers only once it yields.
  const { app, launch } = appWith(`const until = Date.now() + 6000;
while (Date.now() < until);
app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Slow</title>'));`);
  await launch(30_000);
  expect(await app.evaluate(() => 'answered', undefined)).toBe('answered');
}, 40_000);

describe('hidden', () => {
  /** Records, from the app's first line on, every window that shows, takes focus, or goes full screen. */
  const WATCHED = `const seen = []; globalThis.seen = seen;
const see = (what) => { if (!seen.includes(what)) seen.push(what); };
const watch = (label, window) => {
  window.on('show', () => see(label + ' show'));
  window.on('focus', () => see(label + ' focus'));
  window.on('enter-full-screen', () => see(label + ' full screen'));
  const timer = setInterval(() => {
    if (window.isDestroyed()) clearInterval(timer);
    else {
      if (window.isVisible()) see(label + ' visible');
      if (window.isFullScreen()) see(label + ' full screen');
    }
  }, 5);
};`;

  /** What the app's windows did, read once whatever they were asked to do has had its time to happen. */
  const seenBy = async (app: AppProcess): Promise<readonly string[]> => {
    // Nothing marks the end of what could show a window: macOS enters and leaves full screen, and restores a window,
    // in an animation that ends well within a second.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return await app.evaluate(() => (globalThis as unknown as { seen: string[] }).seen, undefined);
  };

  /** `dock.isVisible()` reads true for a moment now and then while the app runs, with no Dock icon behind it. */
  const dockShown = (app: AppProcess): Promise<boolean> => app.evaluate(({ app: electronApp }) => electronApp.dock?.isVisible() ?? false, undefined);

  it('shows no window and no Dock icon, whatever the app asks for, through the whole launch', async () => {
    const { app, windows, launch } = appWith(`const { BaseWindow } = require('electron');
${WATCHED}
app.whenReady().then(() => {
  const main = new BrowserWindow({ show: true });
  watch('main', main);
  main.loadURL('data:text/html,<title>Shown</title>');
  main.showInactive(); main.show(); main.focus(); main.moveTop(); main.maximize(); main.minimize(); main.restore();
  watch('fullscreen option', new BrowserWindow({ fullscreen: true }));
  watch('kiosk option', new BrowserWindow({ kiosk: true }));
  watch('simple fullscreen option', new BrowserWindow({ simpleFullscreen: true }));
  const setters = new BrowserWindow();
  watch('setters', setters);
  setters.fullScreenable = true; setters.setFullScreenable(true);
  setters.fullScreen = true; setters.kiosk = true; setters.simpleFullScreen = true;
  setters.setFullScreen(true); setters.setKiosk(true); setters.setSimpleFullScreen(true);
  const base = new BaseWindow({ show: true });
  watch('base', base);
  base.show();
  main.moveAbove(base.getMediaSourceId());
  watch('constructor', new main.constructor());
  watch('base constructor', new base.constructor());
  class Subclass extends BrowserWindow {}
  const subclass = new Subclass();
  watch('subclass', subclass);
  globalThis.kinds = [main.constructor === BrowserWindow, base.constructor === BaseWindow, subclass instanceof Subclass, subclass instanceof BrowserWindow, subclass instanceof BaseWindow, main instanceof BrowserWindow, base instanceof BaseWindow];
  const spaces = new BrowserWindow();
  watch('all workspaces', spaces);
  spaces.setVisibleOnAllWorkspaces(true); spaces.visibleOnAllWorkspaces = true;
  app.on('browser-window-created', (_event, window) => watch('popup', window));
  app.focus({ steal: true });
  if (process.platform === 'darwin') { app.show(); app.dock.show(); app.setActivationPolicy('regular'); main.setEnabled(false); }
});`, [], true);
    await launch();
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'const popup = window.open(""); popup.document.write("<title>Popup</title>"); popup.document.close()', userGesture: true });
    await expect.poll(() => windows.open().length).toBe(2);
    expect(await seenBy(app)).toEqual([]);
    expect(await app.evaluate(() => (globalThis as unknown as { kinds: boolean[] }).kinds, undefined)).toEqual([true, true, true, true, true, true, true]);
    // macOS disables a window under a sheet, which would show it: the window stays enabled.
    if (process.platform === 'darwin') expect(await app.evaluate(({ BrowserWindow: Window }) => Window.getAllWindows().every((window) => window.isEnabled()), undefined)).toBe(true);
    expect(await app.evaluate(({ BrowserWindow: Window }) => Window.getAllWindows().map((window) => window.isFullScreenable()), undefined)).not.toContain(true);
    await expect.poll(() => dockShown(app)).toBe(false);
  });

  it('keeps a page\'s HTML full screen inside its window: a window\'s, a popup\'s, a view\'s, and a <webview>\'s', async () => {
    const { app, launch } = appWith(`const { BaseWindow } = require('electron');
${WATCHED}
globalThis.entered = {};
const enter = (label, contents, loaded = false) => {
  const request = () => contents.executeJavaScript('document.documentElement.requestFullscreen().then(() => document.fullscreenElement === document.documentElement)', true).then(
    (value) => { globalThis.entered[label] = value; },
    (error) => { globalThis.entered[label] = String(error); },
  );
  if (loaded) request();
  else contents.once('did-finish-load', request);
};
app.whenReady().then(() => {
  const main = new BrowserWindow();
  watch('main', main);
  enter('window', main.webContents);
  main.webContents.setWindowOpenHandler(() => ({ action: 'allow' }));
  const popup = new Promise((resolve) => main.webContents.once('did-create-window', (window) => { watch('popup', window); resolve(window); }));
  // Written into, since a page cannot open a data: URL in a new window, and asked once its document is closed.
  main.webContents.once('did-finish-load', () => Promise.all([popup, main.webContents.executeJavaScript('const popup = window.open(""); popup.document.write("<title>Popup</title>"); popup.document.close()', true)]).then(([window]) => enter('popup', window.webContents, true)));
  main.loadURL('data:text/html,<title>Main</title>');
  const base = new BaseWindow();
  watch('base', base);
  const view = new WebContentsView();
  base.contentView.addChildView(view);
  enter('view', view.webContents);
  view.webContents.loadURL('data:text/html,<title>View</title>');
  const host = new BrowserWindow({ webPreferences: { webviewTag: true } });
  watch('host', host);
  host.webContents.on('did-attach-webview', (_event, guest) => enter('webview', guest));
  host.loadURL('data:text/html,<title>Host</title><webview src="data:text/html,<title>Guest</title>"></webview>');
});`, [], true);
    await launch();
    // The pages are full screen, each in its own window, so nothing passes for want of a page that asked.
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { entered: Record<string, unknown> }).entered, undefined), { timeout: 10_000 }).toEqual({ window: true, popup: true, view: true, webview: true });
    expect(await seenBy(app)).toEqual([]);
  });

  it('answers a page\'s dialogs without showing its window', async () => {
    const { app, windows, dialogs, dialogErrors, launch } = appWith(`${WATCHED}
app.whenReady().then(() => { const window = new BrowserWindow(); watch('window', window); window.loadURL('data:text/html,<title>Asking</title>'); });`, [], true);
    dialogs.add('accept');
    await launch();
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'document.title = String(confirm("First?")); setTimeout(() => { document.title += " " + String(confirm("Sure?")); }, 50)' });
    await expect.poll(() => windows.require().page.title()).toBe('true true');
    expect(dialogErrors).toEqual([]);
    expect(await app.evaluate(() => (globalThis as unknown as { seen: string[] }).seen, undefined)).toEqual([]);
  });

  it('runs the worker threads the main process starts, at its first line and later', async () => {
    const { app, directory, launch } = appWith(`const { Worker } = require('node:worker_threads');
globalThis.ran = [];
const start = (label) => new Worker(require('node:path').join(__dirname, 'worker.js')).on('message', () => globalThis.ran.push(label));
start('first line');
app.whenReady().then(() => {
  new BrowserWindow().loadURL('data:text/html,<title>Workers</title>');
  setTimeout(() => start('later'), 200);
});`, [], true);
    writeFileSync(path.join(directory, 'worker.js'), 'require(\'node:worker_threads\').parentPort.postMessage(\'ran\');\n');
    await launch();
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { ran: string[] }).ran.toSorted(), undefined), { timeout: 10_000 }).toEqual(['first line', 'later']);
  });

  it.each([true, false])('switches between two windows, each kept hidden in a hidden run (hidden: %s)', async (hidden) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-switch-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow } = require('electron');
${WATCHED}
app.whenReady().then(() => {
  for (const title of ['First', 'Second']) {
    const window = new BrowserWindow({ show: false });
    watch(title, window);
    window.loadURL('data:text/html,<title>' + title + '</title>');
  }
});\n`);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'switch-test', main: 'main.js' }));
    const surface = new ElectronSurface(resolveOptions({ hidden, executablePath: electronBinary() }), { projectRoot: directory, app: { appPath: '.' }, executable: electronBinary(), env: process.env, hidden });
    surfaces.push(surface);
    const operation = { signal: new AbortController().signal, timeoutMs: 20_000, origin: 'test' } satisfies EngineCall;
    await surface.openApp({}, operation);
    const titles = async (): Promise<string[]> => (await surface.screens(operation)).map(({ title }) => title).toSorted();
    await expect.poll(titles).toEqual(['First', 'Second']);
    const [first, second] = await surface.screens(operation);
    await surface.activateWindow(surface.screenWindow(second!.id), operation);
    expect((await surface.screens(operation)).map(({ focused }) => focused)).toEqual([false, true]);
    await surface.activateWindow(surface.screenWindow(first!.id), operation);
    expect((await surface.screens(operation)).map(({ focused }) => focused)).toEqual([true, false]);
    if (hidden) expect(await surface.evaluate(() => (globalThis as unknown as { seen: string[] }).seen, undefined, operation)).toEqual([]);
  });

  it.skipIf(process.platform !== 'darwin')('refuses a native key press, which needs a window on screen, and names --headed', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-native-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow } = require('electron'); app.whenReady().then(() => ${LOADED});\n`);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'native-test', main: 'main.js' }));
    const surface = new ElectronSurface(resolveOptions({ hidden: true, executablePath: electronBinary() }), { projectRoot: directory, app: { appPath: '.' }, executable: electronBinary(), env: process.env, hidden: true });
    surfaces.push(surface);
    const operation = { signal: new AbortController().signal, timeoutMs: 20_000, origin: 'test' } satisfies EngineCall;
    await surface.openApp({}, operation);
    await expect(surface.pressNativeKey('Meta+K', operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('--headed turns hiding off') });
  });

  it('turns hiding off in a --headed run', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-headed-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow } = require('electron'); app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Headed</title>'));\n`);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'headed-test', main: 'main.js' }));
    const signal = new AbortController().signal;
    const operation = { signal, timeoutMs: 20_000, origin: 'test' } satisfies EngineCall;
    const worker = await electron({ hidden: true, executablePath: electronBinary() }).start!({ app: { declared: { appPath: '.' } }, projectRoot: directory, headed: true, signal, onEvent: () => undefined });
    try {
      const handle = await worker.open({ signal });
      await handle.openApp!({}, operation);
      const { app } = handle.extend!(testSteps(20_000), {} as Screen);
      // The window keeps the options the app gave it: nothing made it unable to go full screen.
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isFullScreenable()))).toEqual([true]);
    } finally {
      await worker.dispose({ signal });
    }
  });

  it('shows no error box for an error the main process does not catch, and quotes it when the launch fails', async () => {
    const failure = await appWith('this is not JavaScript', [], true).launch(5000).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^the app opened no window within .*Uncaught exception in the main process: SyntaxError: Unexpected identifier 'is'/s) });
  });

  it.each([
    ['writes its console to a file', `console.error = (...args) => require('node:fs').appendFileSync(require('node:path').join(__dirname, 'log.txt'), args.join(' '));`],
    ['has a console that throws', `console.error = () => { throw new Error('logger broke'); };`],
  ])('quotes an error the main process does not catch when the launch fails, even if the app %s', async (_, logger) => {
    const failure = await appWith(`${logger}\napp.whenReady().then(() => setTimeout(() => { throw new Error('startup failed'); }));`, [], true).launch(5000).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^the app opened no window within .*Uncaught exception in the main process: Error: startup failed/s) });
  });

  it('keeps the app running after an error its main process does not catch, whatever was thrown, and writes it to the app\'s log', async () => {
    const { app, logs, launch } = appWith(`app.whenReady().then(() => ${LOADED});`, [], true);
    await launch();
    await app.evaluate(() => {
      setTimeout(() => {
        throw null;
      });
      setTimeout(() => {
        throw new Error('thrown later');
      }, 10);
      setTimeout(() => {
        const error = new Error('no stack');
        Object.defineProperty(error, 'stack', {
          get: () => {
            throw new Error('stack getter');
          },
        });
        throw error;
      }, 20);
    }, undefined);
    await expect.poll(() => logs.filter((line) => line.includes('Uncaught exception in the main process'))).toEqual([
      '[main] Uncaught exception in the main process: null',
      expect.stringMatching(/^\[main\] Error: thrown later\n.*\nUncaught exception in the main process: Error: thrown later$/s),
      '[main] Uncaught exception in the main process, of a value the engine could not describe',
    ]);
    expect(await app.evaluate(() => 'running', undefined)).toBe('running');
  });

  it('leaves an error its main process does not catch to the app\'s own handler', async () => {
    const { app, logs, launch } = appWith(`process.on('uncaughtException', (error) => console.log('handled ' + error.message));
app.whenReady().then(() => ${LOADED});`, [], true);
    await launch();
    await app.evaluate(() => {
      setTimeout(() => {
        throw new Error('thrown later');
      });
    }, undefined);
    // The engine's handler runs before the app's, so its line would come first.
    await expect.poll(() => logs.filter((line) => line.startsWith('[main]'))).toEqual(['[main] handled thrown later']);
  });

  // A process that prints its inspector's address and ends before it stops for the engine: the engine's connection
  // fails, or closes, as the process ends. `--inspect` stops for no one.
  it.skipIf(process.platform === 'win32')('reports a process that ends before it stops for the engine as the app quitting, with what it wrote', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-ends-early-'));
    directories.push(directory);
    const wrapper = path.join(directory, 'node-that-ends');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --inspect=0 -e "console.error('ended early'); process.exit(3)"\n`, { mode: 0o755 });
    const started = Date.now();
    const failure = await appWith('', [], true, wrapper).launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^the app quit before it opened a window .*ended early/s) });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  // A packaged app built with the EnableNodeCliInspectArguments fuse off ignores the switch, as this wrapper does.
  it.skipIf(process.platform === 'win32').each([
    ['a window', `new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Unhidden</title>')`],
    ['only a BaseWindow, which has no page', `new (require('electron').BaseWindow)({ show: false })`],
  ])('fails the launch, and leaves no process, for an app that opens no inspector and %s', async (_label, window) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-no-inspector-'));
    directories.push(directory);
    const wrapper = path.join(directory, 'electron-without-inspector');
    writeFileSync(wrapper, `#!/bin/sh\nfor argument; do shift; [ "$argument" = --inspect-brk=0 ] || set -- "$@" "$argument"; done\nexec ${JSON.stringify(electronBinary())} "$@"\n`, { mode: 0o755 });
    const { directory: appDirectory, launch } = appWith(`app.whenReady().then(() => ${window});`, [], true, wrapper);
    const failure = await launch(5000).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/electron\(\{ hidden \}\) needs the app's main process to open an inspector, and it opened none, so nothing kept its windows hidden/) });
    expect(await gone(appDirectory)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('says the app did not start, rather than that it opened no inspector, when the launch runs out of time before either', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-slow-start-'));
    directories.push(directory);
    const wrapper = path.join(directory, 'electron-slow-to-start');
    writeFileSync(wrapper, `#!/bin/sh\nsleep 30\nexec ${JSON.stringify(electronBinary())} "$@"\n`, { mode: 0o755 });
    const failure = await appWith(`app.whenReady().then(() => ${LOADED});`, [], true, wrapper).launch(3000).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^the app did not start within \d+ms: its main process printed no inspector address/) });
    expect(await gone(directory)).toBe(true);
  });

  // An inspector that never stops at a first line, as Electron's does not when a packaged app's main script fails to load.
  it.skipIf(process.platform === 'win32')('says the main script may have failed to load when the app never stops for the engine', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-never-stops-'));
    directories.push(directory);
    const wrapper = path.join(directory, 'node-never-stops');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --inspect=0 -e "setInterval(() => undefined, 1000)"\n`, { mode: 0o755 });
    const failure = await appWith('', [], true, wrapper).launch(3000).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^the engine could not hide the app's windows within \d+ms: the app's main script may have failed to load/) });
    expect(await gone(directory)).toBe(true);
  });

  // A binary whose main process stops for the inspector but has no Electron in it: the engine's code fails while the app waits.
  it.skipIf(process.platform === 'win32')('fails the launch, and leaves no process, when the engine cannot run its code before the app\'s', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-not-electron-'));
    directories.push(directory);
    writeFileSync(path.join(directory, 'waiting.js'), 'setInterval(() => undefined, 1000);\n');
    const wrapper = path.join(directory, 'node-not-electron');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --inspect-brk=0 ${JSON.stringify(path.join(directory, 'waiting.js'))}\n`, { mode: 0o755 });
    const started = Date.now();
    const failure = await appWith('', [], true, wrapper).launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/electron\(\{ hidden \}\) could not keep this app's windows hidden \(.*\)\. Remove hidden/) });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await gone(directory)).toBe(true);
  });
});

describe('screen.activate', () => {
  it('shows no window for a wait cancelled while the window is brought to the front', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const first = windows.require();
    const cancel = new AbortController();
    const operation = { signal: cancel.signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
    await expect.poll(() => windows.open().length).toBe(2);
    const second = windows.open()[1]!;
    Object.assign(second.page, {
      bringToFront: () => {
        cancel.abort();
        return Promise.resolve();
      },
    });
    await expect(surface.activateWindow(second, operation)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(windows.current()).toBe(first);
  });
});

describe('context.waitForDownload', () => {
  it('fails in its time, and runs no trigger, while the app\'s main process is too busy to answer', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    // The main process loops for four seconds: nothing it is asked is answered until then.
    void app.evaluate(() => {
      const until = Date.now() + 4000;
      while (Date.now() < until);
    }, undefined).catch(() => undefined);
    let triggered = false;
    const operation = { signal: new AbortController().signal, timeoutMs: 1000, origin: 'test' } satisfies EngineCall;
    const started = Date.now();
    const failure = await surface.waitForDownload(() => {
      triggered = true;
      return Promise.resolve();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ACTION_FAILED', message: 'no download finished within 1000ms: the app\'s main process did not answer' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(triggered).toBe(false);
  });

  it('ends as cancelled, at once, when its step is cancelled while the busy main process is asked', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    void app.evaluate(() => {
      const until = Date.now() + 1500;
      while (Date.now() < until);
    }, undefined).catch(() => undefined);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 50);
    const operation = { signal: cancel.signal, timeoutMs: 1000, origin: 'test' } satisfies EngineCall;
    const started = Date.now();
    const failure = await surface.waitForDownload(() => Promise.resolve(), operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED', message: 'context.waitForDownload cancelled' });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('runs no trigger for a step cancelled while the app was asked for its downloads', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const cancel = new AbortController();
    cancel.abort();
    let triggered = false;
    const operation = { signal: cancel.signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    const failure = await surface.waitForDownload(() => {
      triggered = true;
      return Promise.resolve();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED', message: 'context.waitForDownload cancelled' });
    expect(triggered).toBe(false);
  });
});

describe('agent history navigation', () => {
  it('ends once the window shows the page before, loaded', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'a.html')));`);
    writeFileSync(path.join(directory, 'a.html'), '<title>A</title><h1>A</h1>');
    writeFileSync(path.join(directory, 'b.html'), '<title>B</title><h1>B</h1>');
    await launch();
    await app.evaluate(({ BrowserWindow }, file) => BrowserWindow.getAllWindows()[0]?.loadFile(file), path.join(directory, 'b.html'));
    await expect.poll(() => windows.require().page.url()).toMatch(/b\.html$/);
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(windows.require().page.url()).toMatch(/a\.html$/);
    expect((await surface.observe({}, operation)).location).toMatch(/a\.html$/);
  });

  it('ends once the page before has fired its load event, not as its document commits', async () => {
    // The page before holds its load on an image the server answers late, every time it is asked.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      if (request.url === '/slow.svg') {
        setTimeout(() => { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, 1500);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(request.url === '/b' ? '<title>B</title><h1>B</h1>' : '<title>A</title><h1>A</h1><img src="/slow.svg">');
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(shown.url()).toMatch(/\/a$/);
    expect(await shown.evaluateInPage('() => document.readyState', undefined)).toBe('complete');
  });

  it('says the back may have happened when the page before is still loading as the step runs out, and refuses one with no page before', async () => {
    // The page before holds its load on an image the server answers well after the step's timeout.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      if (request.url === '/slow.svg') {
        setTimeout(() => { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, 5000);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(request.url === '/b' ? '<title>B</title><h1>B</h1>' : '<title>A</title><h1>A</h1><img src="/slow.svg">');
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 1500, origin: 'test' } satisfies EngineCall;
    // Nothing was sent: there is no page to go back to.
    await expect(surface.back(operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    // The back was sent and the page before committed, but its load had not ended when the step ran out.
    await expect(surface.back(operation)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(shown.url()).toMatch(/\/a$/);
  });

  it('ends at the page before, not at a navigation a frame of the page it leaves makes on its own', async () => {
    // The page before answers late, and the page it leaves holds a frame that keeps going to another fragment in place.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      const send = (html) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html); };
      if (request.url === '/b') return send('<title>B</title><iframe src="/frame"></iframe>');
      if (request.url === '/frame') return send('<script>let n = 0; setInterval(() => location.replace("#" + (n += 1)), 20);</script>');
      setTimeout(() => send('<title>A</title><h1>A</h1>'), 1000);
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    await expect.poll(() => shown.evaluateInPage('() => document.querySelector("iframe")?.contentWindow.location.hash ?? ""', undefined)).not.toBe('');
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test' } satisfies EngineCall;
    const framed = shown.childFrameNavigations;
    await surface.back(operation);
    // The frame navigated while the page before was on its way, and none of that ended the step.
    expect(shown.childFrameNavigations).toBeGreaterThan(framed);
    expect(shown.url()).toMatch(/\/a$/);
    expect(await shown.evaluateInPage('() => document.title', undefined)).toBe('A');
  });

  it('ends once the window has gone back to an entry of the same document at the same URL', async () => {
    const page = `<title>Steps</title><h1 id="step">one</h1><script>
      history.pushState({ step: 'two' }, '');
      document.getElementById('step').textContent = 'two';
      addEventListener('popstate', (event) => { document.getElementById('step').textContent = event.state?.step ?? 'one'; });
    </script>`;
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    // The renderer is busy as the step starts, so the navigation commits well after the command answers.
    const shown = windows.require().page;
    const navigations = shown.sameDocumentNavigations;
    void shown.evaluateInPage('() => { const until = Date.now() + 300; while (Date.now() < until); }', undefined).catch(() => undefined);
    await surface.back(operation);
    // The window has gone back by the time back() returns, not only been told to.
    expect(shown.sameDocumentNavigations).toBe(navigations + 1);
    expect(await shown.evaluateInPage('() => document.getElementById("step").textContent', undefined)).toBe('one');
  });

  it('ends once the window has gone back to an entry only a frame inside the page made', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'outer.html')));`);
    writeFileSync(path.join(directory, 'outer.html'), '<title>Outer</title><iframe src="inner.html"></iframe>');
    writeFileSync(path.join(directory, 'inner.html'), '<title>Inner</title><h1>Inner</h1>');
    await launch();
    const shown = windows.require().page;
    const innerHash = (): Promise<unknown> => shown.evaluateInPage('() => document.querySelector("iframe").contentWindow.location.hash', undefined);
    await expect.poll(() => shown.evaluateInPage('() => document.querySelector("iframe").contentDocument?.readyState', undefined)).toBe('complete');
    // A fragment the frame goes to is an entry of the window's history the page's own document never sees.
    await shown.evaluateInPage('() => { document.querySelector("iframe").contentWindow.location.hash = "two"; }', undefined);
    await expect.poll(innerHash).toBe('#two');
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(await innerHash()).toBe('');
  });

  it('ends once the window has gone back to an entry a cross-origin frame in its own renderer made', async () => {
    // The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const inner = serve(() => '<title>Inner</title><h1>Inner</h1>');
    inner.listen(0, '127.0.0.1', () => {
      const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + inner.address().port + '/inner"></iframe>');
      outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
    });`);
    await launch();
    const shown = windows.require().page;
    const browser = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const { root } = browser;
    const frameTarget = async (): Promise<Protocol.Target.TargetInfo | undefined> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe');
    await expect.poll(async () => (await frameTarget())?.url ?? '').toMatch(/^http:\/\/localhost:\d+\/inner$/);
    const frame = await frameTarget();
    if (frame === undefined) throw new Error('the frame is not in a renderer of its own');
    const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
    const inner = browser.session(sessionId);
    const innerHash = async (): Promise<unknown> => ((await inner.send('Runtime.evaluate', { expression: 'location.hash', returnByValue: true })).result.value);
    await expect.poll(async () => (await inner.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value).toBe('complete');
    // A fragment the frame goes to is an entry of the window's history that neither the page's document nor its renderer sees.
    await inner.send('Runtime.evaluate', { expression: 'location.hash = "two"' });
    await expect.poll(innerHash).toBe('#two');
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(await innerHash()).toBe('');
    expect(shown.url()).toMatch(/\/outer$/);
  });

  it('ends once the window has gone back to the document a cross-origin frame in its own renderer showed before', async () => {
    // The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const inner = serve((request) => '<title>' + request.url + '</title><h1>' + request.url + '</h1>');
    inner.listen(0, '127.0.0.1', () => {
      const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + inner.address().port + '/inner"></iframe>');
      outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
    });`);
    await launch();
    const shown = windows.require().page;
    const { root } = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const frameUrl = async (): Promise<string> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe')?.url ?? '';
    await expect.poll(frameUrl).toMatch(/^http:\/\/localhost:\d+\/inner$/);
    // The frame goes to another document: an entry of the window's history that neither the page's document nor its renderer sees.
    const frame = await shown.evaluateInPage('() => document.querySelector("iframe").src', undefined);
    await shown.evaluateInPage('(url) => { document.querySelector("iframe").src = url + "2"; }', frame);
    await expect.poll(frameUrl).toMatch(/\/inner2$/);
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(await frameUrl()).toMatch(/\/inner$/);
    expect(shown.url()).toMatch(/\/outer$/);
  });

  it('ends once the window has gone back to an entry a cross-origin frame inside a cross-origin frame made', async () => {
    // The page and the innermost frame are on 127.0.0.1, the frame between them on localhost. The innermost frame's parent is in
    // another renderer, so DevTools gives it a target of its own, which only the session of the frame between them is told about.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const deep = serve(() => '<title>Deep</title><h1>Deep</h1>');
    deep.listen(0, '127.0.0.1', () => {
      const middle = serve(() => '<title>Middle</title><iframe src="http://127.0.0.1:' + deep.address().port + '/deep"></iframe>');
      middle.listen(0, '127.0.0.1', () => {
        const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + middle.address().port + '/middle"></iframe>');
        outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
      });
    });`);
    await launch();
    const shown = windows.require().page;
    const browser = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const { root } = browser;
    const deepTarget = async (): Promise<Protocol.Target.TargetInfo | undefined> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe' && info.url.endsWith('/deep'));
    await expect.poll(async () => (await deepTarget())?.url ?? '').toMatch(/^http:\/\/127\.0\.0\.1:\d+\/deep$/);
    const frame = await deepTarget();
    if (frame === undefined) throw new Error('the innermost frame is not in a renderer of its own');
    const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
    const deep = browser.session(sessionId);
    const deepHash = async (): Promise<unknown> => ((await deep.send('Runtime.evaluate', { expression: 'location.hash', returnByValue: true })).result.value);
    await expect.poll(async () => (await deep.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value).toBe('complete');
    // A fragment the innermost frame goes to is an entry of the window's history that neither the page's session nor the middle frame's sees.
    await deep.send('Runtime.evaluate', { expression: 'location.hash = "two"' });
    await expect.poll(deepHash).toBe('#two');
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await surface.back(operation);
    expect(await deepHash()).toBe('');
    expect(shown.url()).toMatch(/\/outer$/);
  });
});

describe('app.evaluate', () => {
  it('returns a number JSON has no word for, and refuses an argument that is not JSON as the test\'s own mistake', async () => {
    const { app, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    expect(await app.evaluate(() => Number.NaN, undefined)).toBeNaN();
    expect(await app.evaluate(() => Number.POSITIVE_INFINITY, undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(await app.evaluate(({ BrowserWindow }) => typeof BrowserWindow.getAllWindows()[0], undefined)).toBe('object');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0], undefined)).toBeTypeOf('object');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(await app.evaluate(() => 1, cyclic).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, 10n).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The protocol would send these as null, or leave them out: the function would run on other data than the test's.
    expect(await app.evaluate(() => 1, { value: Number.POSITIVE_INFINITY }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { fn: () => 42 }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { id: 1, extra: undefined }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { at: new Date(0) }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => { throw new Error('mine'); }, undefined).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'EVALUATE_FAILED', message: 'app.evaluate: Error: mine' });
  });
});

describe('downloads', () => {
  it.skipIf(process.platform === 'win32')('saves inside the attempt a download from a session the app made before any window used it', async () => {
    const launched = appWith(`app.setPath('downloads', require('node:path').join(__dirname, 'outside'));
      app.whenReady().then(() => {
        require('electron').session.fromPartition('persist:later');
        const server = require('node:http').createServer((request, response) => {
          if (request.url !== '/file') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="later.txt"');
          response.end('later');
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    await launched.app.evaluate(({ BrowserWindow, session }, url) => {
      new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('persist:later') } }).webContents.downloadURL(url);
    }, `${origin}/file`);
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads) : [])).toContain('later.txt');
    expect(existsSync(path.join(launched.directory, 'outside', 'later.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('numbers a download whose name the app took itself, by a download or a file written after launch', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, under the name it suggests.
          if (first) item.setSavePath(require('node:path').join(app.getPath('downloads'), item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="' + request.url.slice(1) + '"');
          response.end(request.url);
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const download = async (name: string, expected: string): Promise<void> => {
      await launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);
      await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads).toSorted() : [])).toContain(expected);
    };
    await download('report.txt', 'report.txt');
    await download('report.txt', 'report (1).txt');
    // A file the app wrote there itself after launch.
    writeFileSync(path.join(downloads, 'notes.txt'), 'the app\'s own');
    await download('notes.txt', 'notes (1).txt');
    expect(readFileSync(path.join(downloads, 'report.txt'), 'utf8')).toBe('/report.txt');
    expect(readFileSync(path.join(downloads, 'notes.txt'), 'utf8')).toBe('the app\'s own');
  });

  it.skipIf(process.platform === 'win32')('numbers a download whose name the app took for one still downloading, with no file of that name on disk', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, under the name it suggests.
          if (first) item.setSavePath(require('node:path').join(app.getPath('downloads'), item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="report.txt"');
          if (request.url === '/now') return response.end('now');
          // The first download never finishes: Chromium starts a download once it has a kilobyte of the body.
          response.write(' '.repeat(2048));
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const download = (route: string): Promise<unknown> => launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}${route}`);
    const placed = async (): Promise<string[][]> => (await launched.app.downloads()).map(({ path: saved, state }) => [path.basename(saved), state]);
    await download('/held');
    await expect.poll(placed).toEqual([['report.txt', 'progressing']]);
    // Chromium writes the file as soon as the app names it, so it is removed: only the name the app took is left to number around.
    await expect.poll(() => existsSync(path.join(downloads, 'report.txt'))).toBe(true);
    rmSync(path.join(downloads, 'report.txt'));
    await download('/now');
    await expect.poll(placed).toEqual([
      ['report.txt', 'progressing'],
      ['report (1).txt', 'completed'],
    ]);
    expect(readFileSync(path.join(downloads, 'report (1).txt'), 'utf8')).toBe('now');
  });

  it.skipIf(process.platform === 'win32')('gives a download the name of one the app saved in a folder of its own', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, in a folder outside the downloads folder.
          if (first) item.setSavePath(require('node:path').join(__dirname, 'exports', item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="' + request.url.slice(1) + '"');
          response.end(request.url);
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const exports = path.join(launched.directory, 'exports');
    const download = async (name: string): Promise<void> => {
      await launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);
    };
    await download('report.txt');
    await expect.poll(() => (existsSync(exports) ? readdirSync(exports) : [])).toContain('report.txt');
    await download('report.txt');
    await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads) : [])).toEqual(['report.txt']);
  });
});

/** Simulate a packaged binary with the EnableNodeCliInspectArguments fuse off. */
async function launchWithoutInspector(launched: Launched): Promise<void> {
  const wrapper = path.join(launched.directory, 'no-inspector');
  writeFileSync(wrapper, `#!/bin/sh\nshift\nexec "${electronBinary()}" "$@"\n`, { mode: 0o755 });
  const events = appEvents(launched.logs);
  const data = path.join(launched.directory, 'data');
  const setup: LaunchSetup = { executable: wrapper, projectRoot: launched.directory, app: { appPath: '.' }, env: process.env, userDataDir: data, events };
  await launched.app.launch(setup, { signal: new AbortController().signal, timeoutMs: 20_000, origin: 'test' } satisfies EngineCall);
  expect(launched.logs.join('\n')).toMatch(/opened no inspector/);
}

describe('an app with no inspector', () => {
  it.skipIf(process.platform === 'win32')('opens and saves a download inside the attempt', async () => {
    const launched = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((request, response) => {
        if (request.url !== '/file') return response.end('<title>Loaded</title><a href="/file">file</a>');
        response.setHeader('Content-Disposition', 'attachment; filename="saved.txt"');
        response.end('saved');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await launchWithoutInspector(launched);
    const data = path.join(launched.directory, 'data');
    expect(await launched.app.evaluate(() => 1, undefined).then(() => undefined, (error: unknown) => error)).toMatchObject({ message: expect.stringMatching(/opened no inspector/) });
    await launched.windows.require().page.evaluate(() => document.querySelector('a')?.click());
    await expect.poll(() => (existsSync(path.join(data, 'Downloads')) ? readdirSync(path.join(data, 'Downloads')) : [])).toContain('saved.txt');
  });

  it.skipIf(process.platform === 'win32')('takes its own directory from the window the launch ends on, when the splash it waited for closes during setup', async () => {
    const launched = appWith(`app.on('window-all-closed', () => {}); app.whenReady().then(() => {
      const splash = new BrowserWindow({ show: false });
      splash.webContents.once('did-finish-load', () => setTimeout(() => {
        splash.destroy();
        new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'bundle', 'ui', 'index.html'));
      }, 150));
      splash.loadFile(require('node:path').join(__dirname, 'bundle', 'splash', 'index.html'));
    });`);
    for (const part of ['splash', 'ui']) {
      mkdirSync(path.join(launched.directory, 'bundle', part), { recursive: true });
      writeFileSync(path.join(launched.directory, 'bundle', part, 'index.html'), `<title>${part}</title>`);
    }
    // A packaged app's binary: no app path on the command line, and no inspector to report one.
    const wrapper = path.join(launched.directory, 'packaged');
    writeFileSync(wrapper, `#!/bin/sh\nshift\nexec "${electronBinary()}" "${launched.directory}" "$@"\n`, { mode: 0o755 });
    const events = appEvents(launched.logs);
    const setup: LaunchSetup = { executable: wrapper, projectRoot: launched.directory, app: {}, env: process.env, userDataDir: path.join(launched.directory, 'data'), events };
    await launched.app.launch(setup, { signal: new AbortController().signal, timeoutMs: 20_000, origin: 'test' } satisfies EngineCall);
    expect(await launched.windows.require().page.title()).toBe('ui');
    expect(launched.app.appDirectory).toBe(realpathSync(path.join(launched.directory, 'bundle', 'ui')));
  });
});

describe('a checkbox its label draws', () => {
  it('is shown through a label in its own shadow tree, and not through a label outside it', async () => {
    const page = `<body><label for="inner">Outside</label><div id="host"></div><div id="paired"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" id="inner" data-testid="inner" style="position:absolute;width:0;height:0;margin:0;border:0;padding:0">';
      document.getElementById('paired').attachShadow({ mode: 'open' }).innerHTML = '<div><label for="pair">Box</label></div><div><input type="checkbox" id="pair" data-testid="pair" style="position:absolute;width:0;height:0;margin:0;border:0;padding:0"></div>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const pair = nodes.find((node) => node.testId === 'pair');
    expect(pair).toBeDefined();
    expect(pair?.states?.hidden).toBeUndefined();
    expect(nodes.find((node) => node.testId === 'inner')?.states?.hidden).toBe(true);
  });

  it('is shown through a label around the host of the shadow tree it is slotted into', async () => {
    const page = `<body><label>Wrapped <span id="host"><input type="checkbox" data-testid="wrapped" style="position:absolute;width:0;height:0;margin:0;border:0;padding:0"></span></label><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<b><slot></slot></b>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const wrapped = nodes.find((node) => node.testId === 'wrapped');
    expect(wrapped).toBeDefined();
    expect(wrapped?.states?.hidden).toBeUndefined();
  });
});

describe('values and states read from the DOM', () => {
  // A window the app opens while it starts can be running before the engine is attached, and is not held: one opened later is.
  it('reads a closed shadow root a new window\'s first document attached before any of its other scripts ran', async () => {
    const page = `<head><script>document.documentElement.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<button>Early</button>';</script></head><body><button>Late</button></body>`;
    const { app, windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,<title>First</title>'));`);
    await launch();
    const first = windows.require();
    // dataUrl answers a quoted literal for an app's source; evaluate takes the address itself.
    await app.evaluate(({ BrowserWindow }, url) => {
      void new BrowserWindow({ show: false }).loadURL(url);
      void new BrowserWindow({ show: false }).loadURL(url);
    }, JSON.parse(dataUrl(page)) as string);
    await expect.poll(() => windows.open().length).toBe(3);
    for (const window of windows.open().filter((opened) => opened !== first)) {
      const names: string[] = [];
      const walk = (node: SemanticNode): void => {
        if (node.role === 'button') names.push(node.name ?? '');
        for (const child of node.children ?? []) walk(child);
      };
      walk((await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' })).root);
      expect(names.toSorted()).toEqual(['Early', 'Late']);
    }
  });

  it('reads an editing host\'s text, an option\'s value, and a hidden switch\'s checked state', async () => {
    const page = `<body><div contenteditable data-testid="editor">Hello</div><div contenteditable hidden data-testid="hidden-editor">Hidden <b>text</b></div><select data-testid="country"><option data-testid="us" value="us">United States</option><option data-testid="plain">Plain text</option></select><div role="switch" aria-checked="true" data-testid="switch" hidden>Wi-Fi</div></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const byTestId = (testId: string): SemanticNode | undefined => nodes.find((node) => node.testId === testId);
    expect(byTestId('editor')?.value).toBe('Hello');
    expect(byTestId('hidden-editor')?.value).toBe('Hidden text');
    expect(byTestId('us')?.value).toBe('us');
    expect(byTestId('plain')?.value).toBe('Plain text');
    expect(byTestId('switch')?.states?.checked).toBe(true);
  });

  it('reads a hidden control as disabled by a fieldset in its own tree only', async () => {
    const page = `<body><fieldset disabled><div id="host"></div><input type="checkbox" data-testid="light" style="display:none"></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" data-testid="shadowed" style="display:none">';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const light = nodes.find((node) => node.testId === 'light');
    const shadowed = nodes.find((node) => node.testId === 'shadowed');
    expect([light?.states?.disabled, shadowed === undefined, Boolean(shadowed?.states?.disabled)]).toEqual([true, false, false]);
  });

  it('reads the role an inherited aria-disabled needs from the first valid role token, and a hidden cell\'s from its table', async () => {
    const hidden = 'style="display:none"';
    const page = `<body><div aria-disabled="true">
      <div role="x-foo button" data-testid="listed" ${hidden}>Save</div>
      <table role="grid"><tr><td data-testid="gridcell" ${hidden}>1</td></tr></table>
      <table><tr><td data-testid="cell" ${hidden}>1</td></tr></table>
      <table><tr><th data-testid="lone" ${hidden}>Name</th></tr></table>
      <table><tr><th data-testid="header" ${hidden}>Name</th></tr><tr><td>1</td></tr></table>
    </div></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    // A missing node fails the test: `undefined` must mean a projected node with no disabled state.
    const disabled = (testId: string): boolean | undefined => {
      const node = nodes.find((each) => each.testId === testId);
      if (node === undefined) throw new Error(`no node with test id ${testId}`);
      return node.states?.disabled;
    };
    expect(['listed', 'gridcell', 'cell', 'lone', 'header'].map(disabled)).toEqual([true, true, undefined, undefined, true]);
  });

  it('reads a hidden control slotted into a shadow tree as disabled by a fieldset around its host', async () => {
    const page = `<body><fieldset disabled><div id="host"><input type="checkbox" data-testid="slotted" style="display:none"></div></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const slotted = nodes.find((node) => node.testId === 'slotted');
    expect(slotted).toBeDefined();
    expect(slotted?.states?.disabled).toBe(true);
  });

  it('reads a hidden control in a shadow tree as enabled when a fieldset in a nested component\'s shadow tree is disabled', async () => {
    // A Lit-style app: the control sits in #outer's shadow tree, slotted into an inner component whose own shadow tree
    // wraps the slot in a disabled fieldset. The fieldset is in another tree, so the browser does not disable it.
    const page = `<body><div id="outer"></div><script>
      customElements.define('x-group', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<fieldset disabled><slot></slot></fieldset>'; } });
      document.getElementById('outer').attachShadow({ mode: 'open' }).innerHTML = '<x-group><input type="checkbox" data-testid="nested" style="display:none"></x-group>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    expect(await window.page.evaluate(() => document.getElementById('outer')?.shadowRoot?.querySelector('input')?.matches(':disabled'))).toBe(false);
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const nested = nodes.find((node) => node.testId === 'nested');
    expect(nested).toBeDefined();
    expect(nested?.states?.disabled).toBeUndefined();
  });
});

describe('a modal dialog', () => {
  it('leaves the page behind it out of an observation, and to a locator as the web does', async () => {
    const page = `<body><button>Behind modal</button><dialog id="modal"><p>In modal</p><div class="field"><input aria-label="Name"><span style="display:none">Required</span></div><button>Submit</button></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const listed = async (mode: 'tree' | 'all'): Promise<SemanticNode[]> => {
      const nodes: SemanticNode[] = [];
      const walk = (node: SemanticNode): void => {
        nodes.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      walk((await readWindow(new DevTools(), window, mode, { testIdAttribute: 'data-testid' })).root);
      return nodes;
    };
    const observed = await listed('tree');
    expect(observed.filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Submit']);
    expect(observed.some((node) => node.role === 'dialog')).toBe(true);
    expect(observed.filter((node) => node.text?.includes('Behind modal') === true || node.text?.includes('Required') === true)).toEqual([]);
    // A locator reads every element, the blocked ones too; the click on one is what the dialog refuses.
    const located = await listed('all');
    expect(located.filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Behind modal', 'Submit']);
    expect(located.filter((node) => node.text?.includes('only-in-script') === true)).toEqual([]);
  });

  it.each([
    ['aria-modal="false"', 'aria-modal="false"'],
    ['role="menu"', 'role="menu"'],
  ])('that Chromium does not call modal (%s) leaves no container to answer with the DOM text', async (_label, attributes) => {
    // showModal() still blocks the page, but the dialog's node carries no `modal: true`, so no dialog is found to
    // exempt the elements that hold it: blocking everything would place <body> with the script's source.
    const page = `<body><button>Behind modal</button><dialog id="modal" ${attributes}><p>In modal</p></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    expect(nodes.filter((node) => node.text?.includes('only-in-script') === true)).toEqual([]);
  });
});

describe('node boxes', () => {
  it('are where the page draws them under a page zoom, far down the document', async () => {
    const page = `<body style="margin:0"><div style="height:30000px"></div><button id="far" style="height:12px">Far</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { zoomFactor: 1.5 } }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const drawn = (await window.page.evaluateInPage(`() => { const far = document.getElementById('far'); far.scrollIntoView(); return far.getBoundingClientRect().y; }`, undefined)) as number;
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' })).root);
    const far = nodes.find((node) => node.role === 'button');
    expect(Math.abs((far?.rect?.y ?? Number.NaN) - drawn)).toBeLessThan(1);
  });
});

describe('a link', () => {
  it('reads as the page resolves it, against its <base href>', async () => {
    const page = `<head><base href="https://example.com/help/"></head><body><a href="faq">FAQ</a></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const tree = JSON.stringify((await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' })).root);
    expect(tree).toContain('https://example.com/help/faq');
  });
});

describe('a display: contents wrapper', () => {
  it('holds the controls in it for a query scoped to it', async () => {
    const page = `<body><span style="display:contents"><button>Inside</button></span><button>Outside</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const found = (await locateIn(devtools, window, { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } }, scope: selectorExpression('span[style="display:contents"]') }, { testIdAttribute: 'data-testid' })).nodes;
    expect(found.map((node) => node.name)).toEqual(['Inside']);
  });

  it('takes the controls it holds from beside it, so each is read once', async () => {
    const page = `<body><span style="display:contents" data-testid="wrapper"><button>Inside</button></span><button>Outside</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    expect(nodes.filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Inside', 'Outside']);
    expect(nodes.find((node) => node.testId === 'wrapper')?.children?.map((child) => child.name)).toEqual(['Inside']);
  });

  it('keeps the text of hidden content in it beside the controls it holds', async () => {
    const page = `<body><span style="display:contents" data-testid="wrapper"><button>Go</button><span aria-hidden="true">Note</span></span></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk((await readWindow(new DevTools(), window, 'all', { testIdAttribute: 'data-testid' })).root);
    const wrapper = nodes.find((node) => node.testId === 'wrapper');
    expect(wrapper?.children?.some((child) => child.role === 'button')).toBe(true);
    expect(wrapper?.text).toContain('Note');
  });
});

/**
 * An app whose one window shows `page`, at `scale` device pixels per CSS pixel. The page is a file beside the main
 * script, so none of its text becomes part of the script's code.
 */
function pageApp(page: string, { width, height, scale }: { readonly width: number; readonly height: number; readonly scale: number }): Launched {
  // No application menu: on Linux its bar attaches to a shown window after the page has laid out, shrinking the
  // viewport (200 to 173 CSS pixels under xvfb) while a capture may be running, which paints the masks out of place.
  const launched = appWith(
    `require('electron').Menu.setApplicationMenu(null); app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: ${width}, height: ${height} }).loadFile(require('node:path').join(__dirname, 'page.html')));`,
    [`--force-device-scale-factor=${scale}`],
  );
  writeFileSync(path.join(launched.directory, 'page.html'), page);
  return launched;
}

/** A surface on an app whose one hidden window shows `page`, with a way to find a node by role and name. */
async function surfaceOn(page: string): Promise<{ surface: ElectronSurface; windows: Windows; operation: EngineCall; named(role: string, name: string): Promise<SemanticNode> }> {
  const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(page)}));`);
  await launch();
  const surface = surfaceOver();
  Object.assign(surface, { app, windowList: windows, dialogs });
  const operation = { signal: new AbortController().signal, timeoutMs: 3000, origin: 'test' } satisfies EngineCall;
  const named = async (role: string, name: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: role, exact: true }, name: { kind: 'string', value: name, exact: true } } }, operation))[0]!;
  return { surface, windows, operation, named };
}

it('reads and acts on the document a javascript: link returns', async () => {
  const replacement = '<title>Replacement</title><label><input type=checkbox>After</label>';
  const { surface, windows, operation, named } = await surfaceOn(`<a href="javascript:'${replacement}'">Replace</a>`);
  const { page } = windows.require();
  const link = await named('link', 'Replace');
  await surface.perform(link.ref, { kind: 'tap' }, operation);
  await expect.poll(() => page.title()).toBe('Replacement');

  const checkbox = await named('checkbox', 'After');
  expect((await surface.observe({}, operation)).root.name).toBe('Replacement');
  await expect(surface.perform(link.ref, { kind: 'tap' }, operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
  await surface.perform(checkbox.ref, { kind: 'check' }, operation);
  expect((await named('checkbox', 'After')).states?.checked).toBe(true);
});

describe('check()', () => {
  it('checks a switch Chromium knows by ElementInternals, a role list, or an upper-case aria-checked', async () => {
    const page = `<body>
      <x-switch tabindex="0" style="display:block;width:40px;height:20px">Internal</x-switch>
      <div role="switch checkbox" aria-checked="false" tabindex="0" style="width:40px;height:20px" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Listed</div>
      <div role="checkbox" aria-checked="TRUE" tabindex="0" style="width:40px;height:20px" onclick="document.title = 'clicked'">Upper</div>
      <script>
        customElements.define('x-switch', class extends HTMLElement {
          constructor() {
            super();
            this.internals = this.attachInternals();
            this.internals.role = 'switch';
            this.internals.ariaChecked = 'false';
            this.addEventListener('click', () => { this.internals.ariaChecked = String(this.internals.ariaChecked !== 'true'); });
          }
        });
      </script></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    // The reader runs in the page, which cannot see a role an element gives itself through its internals: the element
    // is found by its text, and its state is Chromium's.
    const internal = (await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Internal', exact: true } } }, operation))[0]!;
    await surface.perform(internal.ref, { kind: 'check' }, operation);
    expect(await windows.require().page.evaluateInPage(`() => document.querySelector('x-switch').internals.ariaChecked`, undefined)).toBe('true');
    await surface.perform((await named('switch', 'Listed')).ref, { kind: 'check' }, operation);
    expect((await named('switch', 'Listed')).states?.checked).toBe(true);
    // Already checked: nothing is clicked.
    await surface.perform((await named('checkbox', 'Upper')).ref, { kind: 'check' }, operation);
    expect(await windows.require().page.title()).not.toBe('clicked');
  });

  it('checks the control a label\'s text names, waits on that control to be enabled, and reads it after the click', async () => {
    const page = `<body>
      <label><input type="checkbox">Plain</label>
      <label><input type="checkbox" aria-disabled="true">Locked</label>
      <input type="checkbox" id="kept"><label for="kept" onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))">Kept</label>
      <label onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))"><input type="checkbox">Wrapped</label>
      <ul><li><label><input type="checkbox" onchange="document.title = 'done ' + this.checked; this.closest('li').remove()">Buy milk</label></li>
      <li><input type="checkbox" id="eggs" onchange="this.closest('li').remove()"><label for="eggs">Buy eggs</label></li></ul>
      <input type="checkbox" id="swap" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'swap' }))"><label for="swap">Swap</label>
      <input type="checkbox" id="taken" onchange="this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'taken' }))"><label for="taken">Taken</label>
      <label><input type="checkbox" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', checked: true }))">Clone</label>
      <input type="checkbox" id="saved" onchange="this.replaceWith(Object.assign(document.createElement('span'), { textContent: 'Saved' }))"><label for="saved">Save</label>
      <input type="checkbox" aria-label="Reset" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', ariaLabel: 'Reset again' }))"></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    const text = async (value: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }, operation))[0]!;
    await surface.perform((await text('Plain')).ref, { kind: 'check' }, operation);
    expect((await named('checkbox', 'Plain')).states?.checked).toBe(true);
    // The label is enabled; the checkbox it names is not, and a click on the label would toggle it.
    await expect(surface.perform((await text('Locked')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names is disabled/) });
    expect((await named('checkbox', 'Locked')).states?.checked).not.toBe(true);
    // The label cancels the click and puts a copy of itself in its place: the checkbox it names is still unchecked.
    await expect(surface.perform((await text('Kept')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it/) });
    expect((await named('checkbox', 'Kept')).states?.checked).not.toBe(true);
    // The same with a label that wraps its checkbox: the checkbox leaves the page with the label, unchecked once the click is cancelled.
    await expect(surface.perform((await text('Wrapped')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it/) });
    // A todo list removes the row, label and box, once the box is checked: the click took.
    await surface.perform((await text('Buy milk')).ref, { kind: 'check' }, operation);
    expect(await windows.require().page.title()).toBe('done true');
    await surface.perform((await text('Buy eggs')).ref, { kind: 'check' }, operation);
    // The label stays and names a new box: that box is read, as the page shows it, whatever the one that left was.
    await expect(surface.perform((await text('Swap')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names now is unchecked/) });
    await expect(surface.perform((await text('Taken')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names now is unchecked/) });
    await surface.perform((await text('Clone')).ref, { kind: 'check' }, operation);
    expect((await named('checkbox', 'Clone')).states?.checked).toBe(true);
    // The label stays and its box, checked, gives way to a "Saved": the click took.
    await surface.perform((await text('Save')).ref, { kind: 'check' }, operation);
    // The box itself, clicked and replaced by an unchecked one.
    await expect(surface.perform((await named('checkbox', 'Reset')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it: it left the page unchecked/) });
  });
});

describe('fill()', () => {
  it('clears an empty element in an editing host without deleting the text after it', async () => {
    const page = `<body><div id="editor" contenteditable>Before <span data-testid="part"></span> after</div></body>`;
    const { surface, windows, operation } = await surfaceOn(page);
    const [part] = await surface.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'part', exact: true } } }, operation);
    await surface.perform(part!.ref, { kind: 'clear' }, operation);
    expect(await windows.require().page.evaluate(() => document.getElementById('editor')?.textContent)).toBe('Before  after');
    // A comment inside the element leaves the same caret.
    await windows.require().page.evaluate(() => document.querySelector('[data-testid="part"]')?.append(document.createComment('note')));
    await surface.perform(part!.ref, { kind: 'clear' }, operation);
    expect(await windows.require().page.evaluate(() => document.getElementById('editor')?.textContent)).toBe('Before  after');
  });

  it('refuses the text of a label inside an open modal dialog when the control it names is behind the modal', async () => {
    const page = `<body><input id="due" type="date" value="2026-01-02" oninput="document.title = 'written'"><dialog id="modal"><label for="due">Due</label></dialog>
      <script>document.getElementById('modal').showModal()</script></body>`;
    const { surface, windows, operation } = await surfaceOn(page);
    const [label] = await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Due', exact: true } } }, operation);
    await expect(surface.perform(label!.ref, { kind: 'fill', value: '2026-03-04', sensitive: false }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/inert/) });
    expect(await windows.require().page.evaluate(() => [(document.getElementById('due') as HTMLInputElement).value, document.title])).toEqual(['2026-01-02', '']);
  });
});

describe('setInputFiles', () => {
  const note = { kind: 'setInputFilePayloads', files: [{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') }] } as const;

  it('fails through a file chooser whose click handler made its input a text one, and fires no change', async () => {
    const page = `<body>
      <input id="picker" type="file" style="display:none" onchange="document.title = 'changed'">
      <button onclick="const picker = document.getElementById('picker'); picker.click(); picker.type = 'text'">Pick</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    await expect(surface.perform((await named('button', 'Pick')).ref, note, operation)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/no longer takes files/) });
    expect(await windows.require().page.title()).not.toBe('changed');
  });

  it('gives a directory, the files under it, to an input with webkitdirectory, and refuses it to one without, and files to one with it', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'e2e-electron-folder-'));
    directories.push(folder);
    mkdirSync(path.join(folder, 'sub'));
    writeFileSync(path.join(folder, 'a.txt'), 'a');
    writeFileSync(path.join(folder, 'sub', 'b.txt'), 'b');
    const listed = "document.title = [...this.files].map((file) => file.webkitRelativePath).sort().join(',')";
    const page = `<body>
      <input type="file" webkitdirectory data-testid="folder" onchange="${listed}">
      <input type="file" data-testid="plain" onchange="document.title = 'plain'">
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.webkitdirectory = true; picker.onchange = function () { ${listed} }; picker.click()">Pick folder</button>
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.onchange = () => { document.title = 'picked'; }; picker.click()">Pick files</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    const byTestId = async (value: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, operation))[0]!;
    const base = path.basename(folder);
    const uploaded = `${base}/a.txt,${base}/sub/b.txt`;
    // Chromium lists the directory in a later task, and the input's change event fires after it.
    await surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [folder] }, operation);
    await expect.poll(() => windows.require().page.title()).toBe(uploaded);
    await windows.require().page.evaluate(() => (document.title = ''));
    await surface.perform((await named('button', 'Pick folder')).ref, { kind: 'setInputFiles', paths: [folder] }, operation);
    await expect.poll(() => windows.require().page.title()).toBe(uploaded);
    await expect(surface.perform((await byTestId('plain')).ref, { kind: 'setInputFiles', paths: [folder] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes no directory/) });
    await expect(surface.perform((await named('button', 'Pick files')).ref, { kind: 'setInputFiles', paths: [folder] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes no directory/) });
    // A directory beside another path is no folder upload.
    await expect(surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [folder, path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/one directory alone/) });
    // An input with webkitdirectory lets the user pick a folder only: a file, from disk or from memory, is refused.
    await expect(surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    await expect(surface.perform((await byTestId('folder')).ref, note, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    await expect(surface.perform((await named('button', 'Pick folder')).ref, { kind: 'setInputFiles', paths: [path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    expect(await windows.require().page.title()).toBe(uploaded);
  });

  it('gives the files to a file chooser\'s input the app never put in the document', async () => {
    const page = `<body><button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.onchange = () => { document.title = picker.files[0].name + ' ' + picker.files[0].type; }; picker.click()">Pick</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    await surface.perform((await named('button', 'Pick')).ref, note, operation);
    expect(await windows.require().page.title()).toBe('note.txt text/plain');
  });
});

describe('pixels', () => {
  it('withholds the pixels when the page takes the masks away', async () => {
    const page = `<body style="margin:0"><iframe style="border:0;width:300px;height:200px" srcdoc="<body style=margin:0;background:red>"></iframe><script>new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) if (node.popover) node.remove(); }).observe(document.documentElement, { childList: true });</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const result = await withPixels(devtools, await readWindow(devtools, window, 'tree', { testIdAttribute: 'data-testid' }), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    expect(result.pixels).toBeUndefined();
    expect(result.maskedRegionCount).toBe(1);
  });

  it('masks a nested document in a page its root zooms', async () => {
    const page = `<html style="zoom:2"><body style="margin:0"><div style="height:20px"></div><iframe style="border:0;margin-left:30px;width:100px;height:50px" srcdoc="<body style=margin:0;background:red>"></iframe></body></html>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300 }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const { pixels } = await withPixels(devtools, await readWindow(devtools, window, 'tree', { testIdAttribute: 'data-testid' }), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    const { data: rgba, width, height } = decodeSync(pixels!.data);
    let red = 0;
    for (let at = 0; at < rgba.length; at += rgba.length / (width * height)) if (rgba[at]! > 200 && rgba[at + 1]! < 50) red += 1;
    expect(red).toBe(0);
  });

  /** An observation with pixels of a window showing `page`, and how many of its pixels are red. */
  async function observed(page: string): Promise<{ readonly pixels: boolean; readonly red: number; readonly masked: number | undefined }> {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${dataUrl(page)}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const { pixels, maskedRegionCount } = await withPixels(devtools, await readWindow(devtools, window, 'tree', { testIdAttribute: 'data-testid' }), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    if (pixels === undefined) return { pixels: false, red: 0, masked: maskedRegionCount };
    const { data: rgba, width, height } = decodeSync(pixels.data);
    let red = 0;
    for (let at = 0; at < rgba.length; at += rgba.length / (width * height)) if (rgba[at]! > 200 && rgba[at + 1]! < 50) red += 1;
    return { pixels: true, red, masked: maskedRegionCount };
  }

  const RED_FRAME = `<iframe style="border:0;width:200px;height:100px" srcdoc="<body style=margin:0;background:red>"></iframe>`;
  /** Runs `reaction` in the page the moment the masks are placed. */
  const onMasks = (reaction: string): string => `<script>new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) if (node.popover) { ${reaction} } }).observe(document.documentElement, { childList: true });</script>`;

  it('paints its masks over the app\'s own !important styles', async () => {
    for (const rule of ['[popover]{opacity:0 !important}', 'div{opacity:0 !important}', 'div{background:transparent !important}', 'div{visibility:hidden !important}']) {
      expect(await observed(`<style>${rule}</style><body style="margin:0">${RED_FRAME}</body>`), rule).toEqual({ pixels: true, red: 0, masked: 1 });
    }
  });

  it('refuses a screenshot when a password field appears, or a masked element moves, after the masks are placed', async () => {
    const refusal = async (reaction: string): Promise<string> => {
      const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${dataUrl(`<body style="margin:0">${RED_FRAME}${onMasks(reaction)}</body>`)}));`);
      await launch();
      return String(await screenshotBytes(new DevTools(), windows.require(), () => undefined).then(() => 'taken', (error: unknown) => error));
    };
    expect(await refusal(`const field = document.createElement('input'); field.type = 'password'; document.body.append(field);`)).toMatch(/appeared while the screenshot was taken/);
    expect(await refusal(`document.querySelector('iframe').style.marginLeft = '60px';`)).toMatch(/moved while the screenshot was taken/);
  });

  it('gives no screenshot of a window that left the app while it was captured', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${process.platform === 'linux'}, width: 300, height: 200 }).loadURL('data:text/html,<title>Loaded</title>'));`);
    await launch();
    // In the app when the screenshot is asked for, gone from it once the capture is done.
    const answers = [undefined, 'the window left the app'];
    const refused = await screenshotBytes(new DevTools(), windows.require(), () => answers.shift()).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/left the app/) });
  });

  it('gives no screenshot when the window loaded another document while it was captured', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${process.platform === 'linux'}, width: 300, height: 200 }).loadURL('data:text/html,<title>Loaded</title>'));`);
    await launch();
    const window = windows.require();
    // In the app at both checks, with another document loaded in between, as two navigations would leave it.
    const refused = await screenshotBytes(new DevTools(), window, () => {
      setTimeout(() => window.page.documentChanged(), 0);
      return undefined;
    }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/loaded another document/) });
  });

  it('gives each of two captures taken at once its own masks', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,<body style="margin:0"><iframe style="border:0;width:300px;height:200px" srcdoc="<body style=margin:0;background:red>"></iframe></body>'));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const raw = await readWindow(devtools, window, 'tree', { testIdAttribute: 'data-testid' });
    const snapshot = { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } };
    const captures = await Promise.all([1, 2, 3].map(() => withPixels(devtools, raw, snapshot)));
    for (const { pixels } of captures) {
      const rgba = decodeSync(pixels!.data).data;
      expect([rgba[0], rgba[1], rgba[2]]).toEqual([0, 0, 0]);
    }
  });

  it('captures the part of the document the window shows, one image pixel per CSS pixel, on a dense display', async () => {
    const page = `<body style="margin:0"><div style="height:2000px;background:rgb(255,0,0)"></div><div style="height:2000px;background:rgb(0,128,0)"></div></body>`;
    // Shown where it can be without taking the screen: a window never shown draws no frame under xvfb, and a capture waits seconds for one.
    // The menu bar is hidden because on Linux it arrives tens of milliseconds after the page loads, and shrinks the viewport between the capture and the size read below.
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300, autoHideMenuBar: true }).loadURL('data:text/html,${page}'));`, ['--force-device-scale-factor=2']);
    await launch();
    const window = windows.require();
    expect(await window.page.evaluate(() => devicePixelRatio)).toBe(2);
    await window.page.evaluate(() => scrollTo(0, 2500));
    const raw = await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' });
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    const size = await window.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const image = decodeSync(pixels!.data);
    expect([image.width, image.height]).toEqual([size.width, size.height]);
    const rgba = image.data;
    const channels = rgba.length / (size.width * size.height);
    const middle = (Math.floor(size.height / 2) * size.width + Math.floor(size.width / 2)) * channels;
    // Scrolled into the green half: the document's top, which a clip that ignored the scroll would show, is red.
    expect([rgba[middle], rgba[middle + 1], rgba[middle + 2]]).toEqual([0, 128, 0]);
  });

  it('captures a window the app showed and then hid, and one it opens and hides later', async () => {
    const { app, windows, launch } = appWith(`const page = (colour) => 'data:text/html,<body style="margin:0;background:' + colour + '"></body>';
      const open = async (url) => { const window = new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300 }); await window.loadURL(url); await new Promise((resolve) => setTimeout(resolve, ${SHOWN_MS})); window.hide(); };
      app.whenReady().then(() => open(page('rgb(0,128,0)')));
      globalThis.openSecond = () => setTimeout(() => open(page('rgb(0,0,255)')));`);
    await launch();
    const hidden = (): Promise<boolean[]> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible()), undefined);
    const corner = async (window: AppWindow): Promise<number[]> => {
      const raw = await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' });
      const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
      return [...decodeSync(pixels!.data).data.subarray(0, 3)];
    };
    const first = windows.require();
    await expect.poll(hidden, { timeout: 10_000 }).toEqual([false]);
    expect(await corner(first)).toEqual([0, 128, 0]);
    await app.evaluate(() => void (globalThis as unknown as { openSecond: () => unknown }).openSecond(), undefined);
    await expect.poll(() => windows.open().length, { timeout: 10_000 }).toBe(2);
    await expect.poll(hidden, { timeout: 10_000 }).toEqual([false, false]);
    expect(await corner(windows.open().find((window) => window !== first)!)).toEqual([0, 0, 255]);
  });

  it('captures the whole page, one image pixel per CSS pixel, on a dense display, and says how far it is scrolled', async () => {
    const page = `<body style="margin:0;overflow-x:hidden"><div style="height:2000px;background:rgb(255,0,0)"></div><div style="height:2000px;background:rgb(0,128,0)"></div></body>`;
    const { windows, launch } = pageApp(page, { width: 400, height: 300, scale: 2 });
    await launch();
    const window = windows.require();
    await window.page.evaluate(() => scrollTo(0, 2500));
    const raw = await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' });
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } }, { fullPage: true });
    expect(pixels).toMatchObject({ scroll: { x: 0, y: 2500 } });
    const { data: rgba, width, height } = decodeSync(pixels!.data);
    const contentWidth = await window.page.evaluate(() => document.documentElement.clientWidth);
    // One image pixel per CSS pixel: as wide as the page itself.
    expect([pixels!.logicalWidth, width, height]).toEqual([contentWidth, contentWidth, 4000]);
    const channels = rgba.length / (width * height);
    const at = (y: number): number[] => [...rgba.subarray(y * width * channels, y * width * channels + 3)];
    expect(at(10)).toEqual([255, 0, 0]);
    expect(at(3990)).toEqual([0, 128, 0]);
    // The capture paints past the viewport without moving it.
    expect(await window.page.evaluate(() => scrollY)).toBe(2500);
  });

  /** How many red pixels a PNG holds, and the RGB at one point of it. */
  function inspect(png: Buffer): { readonly width: number; readonly height: number; readonly red: number; at(x: number, y: number): number[] } {
    const { width, height, data: rgba } = decodeSync(png);
    const channels = rgba.length / (width * height);
    let red = 0;
    for (let offset = 0; offset < rgba.length; offset += channels) if (rgba[offset]! > 200 && rgba[offset + 1]! < 50) red += 1;
    return { width, height, red, at: (x, y) => [...rgba.subarray((y * width + x) * channels, (y * width + x) * channels + 3)] };
  }

  const PASSWORD = '<input type="password" value="hunter2" style="display:block;border:0;width:200px;height:40px;background:red">';

  it('masks a password field and a nested document below the viewport in a whole-page screenshot', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:900px"></div>${PASSWORD}<div style="height:200px"></div>${RED_FRAME}<div style="height:200px"></div></body>`;
    // One image pixel per CSS pixel, so the field's place in the page is its place in the file.
    const { windows, launch } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const shot = await screenshotBytes(new DevTools(), windows.require(), () => undefined, { fullPage: true });
    const image = inspect(Buffer.from(shot));
    expect(image.height).toBeGreaterThan(1300);
    expect(image.red).toBe(0);
    expect(image.at(100, 920)).toEqual([0, 0, 0]);
  });

  // The masks are fixed boxes measured at the current scroll: this holds only while the capture paints them where they show.
  it('masks fields above, below, and fixed to the bottom of a scrolled window in a whole-page screenshot', async () => {
    const fixed = '<input type="password" value="pinned" style="position:fixed;bottom:0;left:0;border:0;width:200px;height:30px;background:red">';
    const page = `<body style="margin:0;background:white"><div style="height:100px"></div>${PASSWORD}<div style="height:900px"></div>${PASSWORD}<div style="height:300px"></div>${fixed}</body>`;
    const { windows, launch } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    await window.page.evaluate(() => scrollTo(0, 500));
    const shot = await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true });
    const image = inspect(Buffer.from(shot));
    expect(image.red).toBe(0);
    expect(image.at(100, 120)).toEqual([0, 0, 0]);
    expect(image.at(100, 1060)).toEqual([0, 0, 0]);
    expect(await window.page.evaluate(() => scrollY)).toBe(500);
  });

  it('captures the whole page and its clip at the window\'s zoom, and reads the pixels back at one per CSS pixel', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:900px"></div>${PASSWORD}<div style="height:640px"></div></body>`;
    const { app, windows, launch } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1.5), undefined);
    const window = windows.require();
    await expect.poll(() => window.page.evaluate(() => devicePixelRatio)).toBe(1.5);
    const whole = inspect(Buffer.from(await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true })));
    // 200 CSS pixels wide and 1580 tall, at 1.5 image pixels each.
    expect([whole.width, whole.height, whole.red]).toEqual([300, 2370, 0]);
    const clipped = inspect(Buffer.from(await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true, clip: { x: 0, y: 900, width: 100, height: 40 } })));
    expect([clipped.width, clipped.height, clipped.at(10, 10)]).toEqual([150, 60, [0, 0, 0]]);
    const raw = await readWindow(new DevTools(), window, 'tree', { testIdAttribute: 'data-testid' });
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } }, { fullPage: true });
    const image = decodeSync(pixels!.data);
    expect(pixels).toMatchObject({ logicalWidth: 200 });
    expect([image.width, image.height]).toEqual([200, 1580]);
  });

  it('refuses a whole-page capture past the pixels Electron paints in one screenshot, and takes a clip of it', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:20000px"></div></body>`;
    const { windows, launch } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    const refused = await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('past the 16384 pixels') });
    const clipped = inspect(Buffer.from(await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true, clip: { x: 0, y: 18000, width: 100, height: 100 } })));
    expect([clipped.width, clipped.height]).toEqual([100, 100]);
  });

  it('cuts a whole-page screenshot to a clip in the page, and refuses one with nothing of the page inside it', async () => {
    const page = `<body style="margin:0;overflow-x:hidden"><div style="height:1000px;background:rgb(255,0,0)"></div><div style="height:1000px;background:rgb(0,128,0)"></div></body>`;
    const { windows, launch } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    const shot = await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true, clip: { x: 10, y: 1500, width: 50, height: 40 } });
    const image = decodeSync(Buffer.from(shot));
    expect(image).toMatchObject({ width: 50, height: 40 });
    const rgba = image.data;
    expect([rgba[0], rgba[1], rgba[2]]).toEqual([0, 128, 0]);
    const outside = await screenshotBytes(new DevTools(), window, () => undefined, { fullPage: true, clip: { x: 0, y: 5000, width: 10, height: 10 } }).then(() => undefined, (error: unknown) => error);
    expect(outside).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('is outside the') });
  });
});

describe('video', () => {
  const page = (title: string, colour: string): string => dataUrl(`<title>${title}</title><body style="margin:0;background:${colour}">`);
  const TWO_WINDOWS = `app.whenReady().then(async () => {
    await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
    await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('Two', 'rgb(0,0,255)')});
  });`;

  /** Each frame of a video as one averaged colour. */
  function frameColours(ffmpeg: string, file: string): (readonly [number, number, number])[] {
    const { stdout, status } = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
    expect(status).toBe(0);
    const frames: (readonly [number, number, number])[] = [];
    for (let at = 0; at + 2 < stdout.length; at += 3) frames.push([stdout[at]!, stdout[at + 1]!, stdout[at + 2]!]);
    return frames;
  }

  async function twoWindows(): Promise<{ readonly app: AppProcess; readonly windows: Windows; readonly directory: string; readonly ffmpeg: string }> {
    const { app, windows, launch, directory } = appWith(TWO_WINDOWS);
    await launch();
    await expect.poll(() => windows.open().length).toBe(2);
    return { app, windows, directory, ffmpeg: await ensureFfmpeg(process.env, new AbortController().signal) };
  }

  it('records the shown window, and the next one shown, into one file', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const [one, two] = windows.open();
    const recorder = new Recorder(ffmpeg, directory, 'video/video.webm', () => true);
    recorder.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 400));
    recorder.follow(two!.page);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const segments = await recorder.stop();
    expect(segments).toEqual([{ file: path.join(directory, 'video/video.webm'), startedAt: expect.any(String) as string }]);
    const frames = frameColours(ffmpeg, path.join(directory, 'video', 'video.webm'));
    expect(frames.length).toBeGreaterThan(20);
    const [red, , blue] = frames[0]!;
    expect(red).toBeGreaterThan(180);
    expect(blue).toBeLessThan(80);
    const last = frames.at(-1)!;
    expect(last[0]).toBeLessThan(80);
    expect(last[2]).toBeGreaterThan(180);
  });

  it('records a window the app hid', async () => {
    const { app, windows, launch, directory } = appWith(`const blinking = '<body style="margin:0;background:rgb(255,0,0)"><script>let blue = false; setInterval(() => { blue = !blue; document.body.style.background = blue ? "rgb(0,0,255)" : "rgb(255,0,0)"; }, 100)</script>';
      app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,' + encodeURIComponent(blinking)));`);
    await launch();
    const ffmpeg = await ensureFfmpeg(process.env, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, SHOWN_MS));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide(), undefined);
    const recorder = new Recorder(ffmpeg, directory, 'video/hidden.webm', () => true);
    recorder.follow(windows.require().page);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await recorder.stop()).toHaveLength(1);
    // The page turns blue and back while it is hidden: a recording of a window that stopped drawing would hold one colour.
    const frames = frameColours(ffmpeg, path.join(directory, 'video', 'hidden.webm'));
    expect(frames.some(([red, , blue]) => red > 180 && blue < 80)).toBe(true);
    expect(frames.some(([red, , blue]) => red < 80 && blue > 180)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('fails, and keeps no file, when the encoder fails before it writes any video', async () => {
    const { windows, directory } = await twoWindows();
    // An encoder that opens its output, as ffmpeg does before it reads a frame, and then fails.
    const failing = path.join(directory, 'failing-ffmpeg.sh');
    writeFileSync(failing, '#!/bin/sh\nfor output; do :; done\n: > "$output"\ncat > /dev/null\nexit 23\n', { mode: 0o755 });
    const recorder = new Recorder(failing, directory, 'video/failed.webm', () => true);
    recorder.follow(windows.open()[0]!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await recorder.stop().then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('exited with 23') as string });
    expect(existsSync(path.join(directory, 'video', 'failed.webm'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('ends, in its close time, a recording whose encoder stopped reading', async () => {
    // Noise, redrawn every frame: each JPEG is large, so the encoder's input pipe fills in a moment.
    const { windows, launch, directory } = appWith(`const noise = '<body style="margin:0"><canvas width="600" height="400"></canvas><script>const c = document.querySelector("canvas").getContext("2d"); const image = c.createImageData(600, 400); setInterval(() => { for (let i = 0; i < image.data.length; i += 1) image.data[i] = Math.random() * 256; c.putImageData(image, 0, 0); }, 30)</script>';
      app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 600, height: 400 }).loadURL('data:text/html,' + encodeURIComponent(noise)));`);
    await launch();
    // An encoder that never reads a frame: its input pipe fills, and a write waits on it for good.
    const stuck = path.join(directory, 'stuck-ffmpeg.sh');
    writeFileSync(stuck, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const recorder = new Recorder(stuck, directory, 'video/stuck.webm', () => true);
    recorder.follow(windows.require().page);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const started = Date.now();
    await expect(recorder.stop()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(Date.now() - started).toBeLessThan(14_000);
  });

  it('ends a recording whose window never answers the start of its screencast', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const busy = windows.open()[0]!.page;
    // A page that never yields: the window answers no DevTools call its renderer handles.
    void busy.session.send('Runtime.evaluate', { expression: 'while (true) {}' }).catch(() => undefined);
    const recorder = new Recorder(ffmpeg, directory, 'video/busy.webm', () => true);
    recorder.follow(busy);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    expect(await recorder.stop()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(existsSync(path.join(directory, 'video', 'busy.webm'))).toBe(false);
  });

  it('ends a recording, in its close time, while the app\'s main process answers nothing', async () => {
    const { app, windows, directory, ffmpeg } = await twoWindows();
    const recorder = new Recorder(ffmpeg, directory, 'video/blocked.webm', () => true);
    recorder.follow(windows.open()[0]!.page);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The main process runs the browser's DevTools handlers: while it is busy, no window answers the end of its screencast.
    void app.evaluate(() => {
      const end = Date.now() + 15_000;
      while (Date.now() < end);
    }, undefined).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    expect(await recorder.stop()).toEqual([{ file: path.join(directory, 'video/blocked.webm'), startedAt: expect.any(String) as string }]);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('keeps no frame of a window it may not show, and writes no file for a recording with none', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const [one, two] = windows.open();
    const partial = new Recorder(ffmpeg, directory, 'video/partial.webm', (shown) => shown === one!.page);
    partial.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    partial.follow(two!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await partial.stop()).toHaveLength(1);
    for (const [red, , blue] of frameColours(ffmpeg, path.join(directory, 'video', 'partial.webm'))) {
      expect(red).toBeGreaterThan(180);
      expect(blue).toBeLessThan(80);
    }
    const none = new Recorder(ffmpeg, directory, 'video/none.webm', () => false);
    none.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await none.stop()).toEqual([]);
    expect(existsSync(path.join(directory, 'video', 'none.webm'))).toBe(false);
  });
});

describe.skipIf(process.platform !== 'linux')('frame-aligned input', () => {
  it('keeps pointer gestures drawing without a main-process inspector', async () => {
    const launched = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launchWithoutInspector(launched);
    const { app, windows, dialogs } = launched;
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const { page } = windows.require();
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    const drawing = vi.spyOn(page, 'keepDrawing');
    const from = { x: 20, y: 40 };
    const target = { x: 80, y: 60 };
    await surface.input('mouse.move', (_, budget) => budget.send(() => page.mouse.move(from.x, from.y)), operation);
    expect(drawing).toHaveBeenCalledOnce();
    for (const action of [
      { kind: 'hover' }, { kind: 'longPress', durationMs: 10 }, { kind: 'dragTo', target },
      { kind: 'swipe', direction: 'down' }, { kind: 'swipeTo', target, durationMs: 20 },
    ] as const) {
      drawing.mockClear();
      await surface.performAt(from, action, operation);
      expect(drawing, action.kind).toHaveBeenCalledOnce();
    }
  });

  it('keeps a hidden window drawing during a wheel turn and leaves it alone once shown', async () => {
    const html = `<title>Scroll</title><body style="height: 5000px"><script>addEventListener('wheel', () => document.title = 'Scrolled')</script>`;
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL(${dataUrl(html)}));`);
    await launch();
    const surface = surfaceOver();
    Object.assign(surface, { app, windowList: windows, dialogs });
    const { page } = windows.require();
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    expect(await app.evaluate(({ app: electronApp }) => electronApp.commandLine.hasSwitch('disable-frame-rate-limit'), undefined)).toBe(false);
    let starts = 0;
    const off = page.session.on('Page.screencastVisibilityChanged', () => starts++);
    const wheel = () => surface.input('mouse.wheel', (window, budget) => sendWheel(budget, window, 0, 100), operation);
    await wheel();
    expect(await page.title()).toBe('Scrolled');
    expect(starts).toBe(1);

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show(), undefined);
    await wheel();
    expect(starts).toBe(1);

    // A busy inspector cannot confirm the window is still visible.
    vi.spyOn(app, 'evaluate').mockImplementationOnce(() => new Promise(() => {}));
    await wheel();
    expect(starts).toBe(2);
    off();
  });
});

describe('held input across windows', () => {
  it('applies a held modifier and mouse button in another window, releases them on up or close, and isolates a hung chord', async () => {
    const html = `<input id="field" value="abc" /><script>globalThis.moves = []; globalThis.wheels = []; addEventListener('mousemove', (event) => globalThis.moves.push([event.buttons, event.shiftKey])); addEventListener('wheel', (event) => globalThis.wheels.push([event.buttons, event.shiftKey]));</script>`;
    const { app, windows, launch } = appWith(`app.whenReady().then(async () => {
      await new BrowserWindow({ show: false }).loadURL(${dataUrl(`<title>First</title>${html}`)});
      await new BrowserWindow({ show: false }).loadURL(${dataUrl(`<title>Second</title>${html}`)});
      await new BrowserWindow({ show: false }).loadURL(${dataUrl(`<title>Third</title>${html}`)});
    });`);
    await launch();
    await expect.poll(() => windows.open().length, { timeout: 10_000 }).toBe(3);
    const [first, second, third] = windows.open();

    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);
    await second!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);

    await first!.page.keyboard.down('Shift');
    await first!.page.mouse.move(220, 120);
    await first!.page.mouse.down('left');
    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);

    // The wheel comes after the edit: on Linux, a `show: false` window that just repainted its caret hands the page a wheel
    // event up to a second after the send answered, and the engine's wheel waits for the frame that brings it. Read once,
    // not polled: the page has the wheel when the send resolves.
    await second!.page.keyboard.press('ArrowLeft');
    await second!.page.keyboard.press('Backspace');
    await second!.page.mouse.move(30, 30);
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, origin: 'test' } satisfies EngineCall;
    await withBudget(operation, 'wheel', (budget) => sendWheel(budget, second!, 0, 40));
    expect(await second!.page.evaluateInPage('() => [document.getElementById("field").value, globalThis.moves.at(-1), globalThis.wheels.at(-1)]', undefined)).toEqual(['ab', [1, true], [1, true]]);

    await second!.page.keyboard.up('Shift');
    await second!.page.mouse.up('left');

    await first!.page.keyboard.press('ArrowLeft');
    await first!.page.keyboard.press('Backspace');
    await first!.page.mouse.move(40, 40);
    expect(await first!.page.evaluateInPage('() => [document.getElementById("field").value, globalThis.moves.at(-1)]', undefined)).toEqual(['ac', [0, false]]);

    // Input held only on `third` is released on close, while keys and buttons also held on `first` stay held.
    await first!.page.keyboard.down('Shift');
    await first!.page.mouse.down('left');
    await third!.page.keyboard.down('Shift');
    await third!.page.keyboard.down('Meta');
    await third!.page.mouse.move(20, 20);
    await third!.page.mouse.down('left');
    await third!.page.mouse.down('right');
    await app.closeWindow(third!.page);
    await first!.page.mouse.move(50, 50);
    expect(await first!.page.evaluateInPage('() => globalThis.moves.at(-1)', undefined)).toEqual([1, true]);
    await first!.page.keyboard.up('Shift');
    await first!.page.mouse.up('left');
    await first!.page.mouse.move(60, 50);
    expect(await first!.page.evaluateInPage('() => globalThis.moves.at(-1)', undefined)).toEqual([0, false]);

    // A chord timed out on a blocked window fails with ACTION_MAY_HAVE_COMMITTED and never leaks its modifier into another window.
    // The page announces the loop from inside the same script, so the chord starts only once the renderer is busy.
    const busy = new Promise<void>((resolve) => {
      const off = second!.page.session.on('Runtime.consoleAPICalled', ({ args }) => {
        if (args[0]?.value !== 'e2e-busy-loop') return;
        off();
        resolve();
      });
    });
    void second!.page.session.send('Runtime.evaluate', { expression: 'console.log("e2e-busy-loop"); const end = Date.now() + 5000; while (Date.now() < end) {}' }).catch(() => undefined);
    await busy;
    const shortOperation = { signal: new AbortController().signal, timeoutMs: 120, origin: 'test' } satisfies EngineCall;
    const hungOutcome = await withBudget(shortOperation, 'press', (budget) => pressKey(second!, 'Control+A', budget)).then(() => 'resolved', (error: unknown) => error);
    expect(hungOutcome).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/press timed out/) });
    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(2, 2); }', undefined);
    await first!.page.keyboard.type('x');
    expect(await first!.page.evaluateInPage('() => document.getElementById("field").value', undefined)).toBe('acx');
  });
});
