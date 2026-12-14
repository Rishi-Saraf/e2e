/**
 * The app's main process, reached over the Node inspector it opens with
 * `--inspect`: where `app.evaluate` runs, and where the main process's
 * console is read. An app that opens no inspector has none of this.
 */

import { Deadline, withTimeout } from '@e2e-dev/core/engine';
import { Connection, webSocketTransport } from './cdp/connection.ts';
import { consoleText } from './console-text.ts';
import { callForPlainData, checkJsonArgument, describeException, functionSource } from './evaluate.ts';
import type { ElectronMainModule } from './fixtures.ts';

/** One line the main process wrote to its console. */
export type MainConsole = (type: string, text: string) => void;

/** What a launch with `electron({ hidden })` hears from the connection. */
export interface HideHooks {
  /** `keepHidden` ran, and the app's code is about to. */
  readonly ran: () => void;
  /** Connecting failed: called while the app's code still waits, before the inspector is let go. */
  readonly failed: () => void;
}

export class MainProcess {
  private module: Promise<string> | undefined;

  private constructor(private readonly connection: Connection) {}

  /**
   * Connects to the inspector at `url` and starts reading the main process's
   * console, all within `timeoutMs`. With `hide`, the app's code is held at
   * its start (`--inspect-brk`): `keepHidden` runs first, then the app's code.
   */
  static async connect(url: string, options: { readonly timeoutMs: number; readonly onConsole: MainConsole; readonly hide?: HideHooks }): Promise<MainProcess> {
    const { timeoutMs, onConsole, hide } = options;
    const deadline = new Deadline(timeoutMs);
    const connection = new Connection(await webSocketTransport(url, timeoutMs));
    const { root } = connection;
    root.on('Runtime.consoleAPICalled', (event) => {
      // Context 0 is the inspector's own; the app's console calls come from its default context.
      if (event.executionContextId !== 0) onConsole(event.type, consoleText(event.args));
    });
    let closed = false;
    connection.onClose(() => {
      closed = true;
    });
    const main = new MainProcess(connection);
    const start = async (): Promise<void> => {
      await root.send('Runtime.enable');
      if (hide !== undefined) await main.startHidden(hide);
    };
    try {
      await withTimeout(start(), Math.max(1, deadline.remaining()), () => new Error(`no answer from the main process within ${timeoutMs}ms`));
    } catch (cause) {
      // Letting go of the inspector would run the app's code with nothing hidden: the app goes first. A connection that
      // closed has let go already, as an app that quit does.
      if (!closed) hide?.failed();
      connection.close();
      throw cause;
    }
    return main;
  }

  /** Lets the app's code run, which `--inspect-brk` holds at its first line, once `keepHidden` ran. */
  private async startHidden(hide: HideHooks): Promise<void> {
    const { root } = this.connection;
    let off = (): void => undefined;
    const paused = new Promise<void>((resolve, reject) => {
      off = root.on('Debugger.paused', () => resolve());
      this.connection.onClose(() => reject(new Error('the inspector connection closed')));
    });
    paused.catch(() => undefined);
    try {
      await root.send('Debugger.enable');
      await root.send('Runtime.runIfWaitingForDebugger');
      await paused;
    } finally {
      off();
    }
    // Called without awaiting a promise, unlike `evaluate`: no promise settles while the main process is stopped.
    const objectId = await this.electronModule();
    const { exceptionDetails } = await root.send('Runtime.callFunctionOn', { objectId, functionDeclaration: keepHidden.toString(), arguments: [{ objectId }] });
    if (exceptionDetails !== undefined) throw new Error(describeException(exceptionDetails));
    hide.ran();
    await root.send('Debugger.resume');
    await root.send('Debugger.disable');
  }

  /** The main process's `electron` module, held as a remote object for every call to receive. */
  private electronModule(): Promise<string> {
    if (this.module === undefined) {
      const module = (async () => {
        // `require` is in scope only with the command-line API, since Electron 28.
        const { result, exceptionDetails } = await this.connection.root.send('Runtime.evaluate', { expression: "require('electron')", includeCommandLineAPI: true });
        if (exceptionDetails !== undefined || result.objectId === undefined) throw new Error(`the main process has no electron module: ${exceptionDetails === undefined ? result.type : describeException(exceptionDetails)}`);
        return result.objectId;
      })();
      this.module = module;
      module.catch(() => {
        if (this.module === module) this.module = undefined;
      });
    }
    return this.module;
  }

  /**
   * Runs `fn` in the main process with its `electron` module and `arg`, and
   * returns what it returns as plain data (`plainData`). `fn` is sent as
   * source text, and `arg` as JSON.
   */
  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R> {
    checkJsonArgument(arg, 'app.evaluate');
    const source = functionSource(fn, 'app.evaluate');
    const objectId = await this.electronModule();
    return (await callForPlainData(this.connection.root, { objectId, source, leading: [{ objectId }], arg })) as R;
  }

  /** Disconnects. Node waits for its inspector's clients before it exits, so a quitting app is let go of here. */
  close(): void {
    this.connection.close();
  }
}

/**
 * Runs in the main process before the app's code, for `electron({ hidden })`:
 * every window starts hidden whatever its options say, and every call that
 * would show one, bring the app forward, or put the app in the macOS Dock
 * does nothing. Maximizing, minimizing, restoring, and full screen can show
 * a window, so they do nothing too. A window's page opens no native
 * message box for `alert` or `confirm`, which would show the window: the
 * engine answers it over the DevTools protocol. Electron's exports are
 * getters that cannot be replaced, so the window classes are replaced in its
 * native bindings, which its own code reads on first use, the windows
 * `window.open` creates included: a proxy that changes the options, keeping
 * the class's prototype, statics, and `instanceof`. Anything that cannot be
 * done throws, and the launch fails: strict mode makes a write that does
 * nothing throw too.
 */
function keepHidden(electron: ElectronMainModule): void {
  'use strict';
  const version = process.versions.electron ?? '';
  if (Number(version.split('.')[0]) < 30) throw new Error(`it needs Electron 30 or newer, and this app runs Electron ${version}`);
  const native = process as { _linkedBinding?: (name: string) => Record<string, unknown> };
  const isWindowClass = (value: unknown): value is typeof Electron.BaseWindow => typeof value === 'function';
  const replace = (binding: string, name: string): typeof Electron.BaseWindow => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for its native bindings
    const exports = native._linkedBinding?.(binding);
    const Window = exports?.[name];
    if (exports === undefined || !isWindowClass(Window)) throw new Error(`Electron has no ${name} to keep hidden`);
    const hidden = new Proxy(Window, {
      construct: (target, [options], newTarget) => {
        const shown = { show: false, fullscreen: false, simpleFullscreen: false, kiosk: false };
        return Reflect.construct(target, [{ ...options, ...shown, webPreferences: { ...options?.webPreferences, disableHtmlFullscreenWindowResize: true } }], newTarget);
      },
    });
    exports[name] = hidden;
    return hidden;
  };
  const browserWindow = replace('electron_browser_window', 'BrowserWindow');
  const baseWindow = replace('electron_browser_base_window', 'BaseWindow');
  if (electron.BrowserWindow !== browserWindow || electron.BaseWindow !== baseWindow) throw new Error('Electron read its window classes before the engine could replace them');
  const window = baseWindow.prototype;
  for (const method of ['show', 'showInactive', 'focus', 'moveTop', 'maximize', 'minimize', 'restore', 'setFullScreen', 'setSimpleFullScreen', 'setKiosk'] satisfies (keyof Electron.BaseWindow)[]) {
    window[method] = () => undefined;
  }
  const { setVisibleOnAllWorkspaces } = window;
  // macOS shows the app in the Dock again unless told not to.
  window.setVisibleOnAllWorkspaces = function (this: Electron.BaseWindow, visible, options) {
    setVisibleOnAllWorkspaces.call(this, visible, { ...options, skipTransformProcessType: true });
  };
  const setters: Record<string, (this: Electron.BaseWindow, value: boolean) => void> = {
    fullScreen: () => undefined,
    simpleFullScreen: () => undefined,
    kiosk: () => undefined,
    visibleOnAllWorkspaces(value) {
      this.setVisibleOnAllWorkspaces(value);
    },
  };
  for (const [property, set] of Object.entries(setters)) {
    const descriptor = Object.getOwnPropertyDescriptor(window, property);
    if (descriptor?.get === undefined) throw new Error(`Electron has no ${property} property to keep hidden`);
    Object.defineProperty(window, property, { ...descriptor, set });
  }
  const { app } = electron;
  // `-run-dialog` is the internal event Electron's own handler opens the message box from. Only a window's page and a
  // view's are attached by the engine, which answers their dialogs; a <webview> guest keeps Electron's message box.
  // An error thrown once the app runs would open Electron's error box, a window, so the handler is checked for here.
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for its native bindings
  const webContents = native._linkedBinding?.('electron_browser_web_contents').WebContents;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for the method that adds the handler
  if (typeof webContents !== 'function' || !String(webContents.prototype._init).includes('-run-dialog')) {
    throw new Error('Electron no longer opens a page\'s dialogs from the handler the engine removes');
  }
  app.on('web-contents-created', (_event, contents) => {
    const type = contents.getType();
    if (type === 'window' || type === 'browserView') contents.removeAllListeners('-run-dialog');
  });
  app.focus = () => undefined;
  app.show = () => undefined;
  if (app.dock !== undefined) {
    app.dock.hide();
    app.dock.show = () => Promise.resolve();
    const { setActivationPolicy } = app;
    app.setActivationPolicy = (policy) => {
      if (policy !== 'regular') setActivationPolicy.call(app, policy);
    };
  }
}
