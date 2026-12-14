/**
 * The app's main process, reached over the Node inspector it opens with
 * `--inspect`: where `app.evaluate` runs, and where the main process's
 * console is read. An app that opens no inspector has none of this.
 */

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
  /**
   * Connecting failed, `ended` when the connection had closed first, or
   * never opened, as for an app that is ending: called before the inspector
   * is let go.
   */
  readonly failed: (cause: unknown, ended: boolean) => void;
}

export class MainProcess {
  private module: Promise<string> | undefined;

  private constructor(private readonly connection: Connection) {}

  /**
   * Connects to the inspector at `url`, within `connectMs`, and starts
   * reading the main process's console. `signal` lets go of the inspector,
   * at any point. With `hide`, the app's code is held at its start
   * (`--inspect-brk`): `keepHidden` runs first, then the app's code.
   */
  static async connect(url: string, options: { readonly connectMs: number; readonly onConsole: MainConsole; readonly signal: AbortSignal; readonly hide?: HideHooks }): Promise<MainProcess> {
    const { connectMs, onConsole, signal, hide } = options;
    let connection: Connection | undefined;
    let closed = false;
    try {
      connection = new Connection(await webSocketTransport(url, connectMs));
      const opened = connection;
      opened.onClose(() => {
        closed = true;
      });
      if (signal.aborted) opened.close();
      else signal.addEventListener('abort', () => opened.close(), { once: true });
      const { root } = opened;
      root.on('Runtime.consoleAPICalled', (event) => {
        // Context 0 is the inspector's own; the app's console calls come from its default context.
        if (event.executionContextId !== 0) onConsole(event.type, consoleText(event.args));
      });
      const main = new MainProcess(opened);
      // Not bounded: an app whose code runs for long before it yields still answers, and is connected, once it does.
      await root.send('Runtime.enable');
      if (hide !== undefined) await main.startHidden(hide);
      return main;
    } catch (cause) {
      // Letting go of the inspector would run the app's code with nothing hidden: the launch ends the app first. A
      // connection that never opened is as likely an app that is ending as one that closed.
      hide?.failed(cause, closed || connection === undefined);
      connection?.close();
      throw cause;
    }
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
      // A packaged app's main script is compiled before the pause at its first line, so a syntax error in it throws first,
      // and would open Electron's error box: the pause the error makes, the first one, runs `keepHidden` too. Electron's
      // own startup throws and catches errors before then, so the uncaught ones only.
      await root.send('Debugger.setPauseOnExceptions', { state: 'uncaught' });
      await root.send('Runtime.runIfWaitingForDebugger');
      await paused;
    } finally {
      off();
    }
    // Called without awaiting a promise, unlike `evaluate`: no promise settles while the main process is stopped.
    const objectId = await this.electronModule();
    const { exceptionDetails } = await root.send('Runtime.callFunctionOn', { objectId, functionDeclaration: keepHidden.toString(), arguments: [{ objectId }] });
    if (exceptionDetails !== undefined) throw new Error(describeException(exceptionDetails));
    // A worker thread of a process started with `--inspect-brk` waits for a debugger at its own first line, the
    // `waitForDebuggerOnStart` flag aside: each is let go as it is attached, for as long as this connection lives.
    root.on('NodeWorker.attachedToWorker', ({ sessionId }) => {
      const message = JSON.stringify({ id: 1, method: 'Runtime.runIfWaitingForDebugger' });
      void root.send('NodeWorker.sendMessageToWorker', { sessionId, message }).catch(() => undefined);
    });
    await root.send('NodeWorker.enable', { waitForDebuggerOnStart: false });
    hide.ran();
    await root.send('Debugger.setPauseOnExceptions', { state: 'none' });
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
}

/**
 * Runs in the main process before the app's code, for `electron({ hidden })`:
 * every window starts hidden whatever its options say, and every call that
 * would show one, bring the app forward, or put the app in the macOS Dock
 * does nothing. Maximizing, minimizing, restoring, and full screen can show
 * a window, so they do nothing too, and no window can be made full screen:
 * a page's HTML full screen fills its window and leaves the window as it is.
 * A page's `alert` or `confirm` opens no native message box, which would
 * show its window: the engine answers it over the DevTools protocol.
 * Electron's exports are getters that cannot be replaced, so the window
 * classes are replaced in its native bindings, which its own code reads on
 * first use, the windows `window.open` creates included: a proxy that
 * changes the options, keeping the class's prototype, statics, and
 * `instanceof`. Anything that cannot be done throws, and the launch fails:
 * strict mode makes a write that does nothing throw too.
 */
function keepHidden(electron: ElectronMainModule): void {
  'use strict';
  const version = process.versions.electron ?? '';
  const major = Number.parseInt(version, 10);
  if (Number.isNaN(major) || major < 30) throw new Error(`it needs Electron 30 or newer, and this app runs ${version === '' ? 'an Electron that reports no version' : `Electron ${version}`}`);
  const native = process as { _linkedBinding?: (name: string) => Record<string, unknown> };
  const isWindowClass = (value: unknown): value is typeof Electron.BaseWindow => typeof value === 'function';
  const replace = (binding: string, name: string): typeof Electron.BaseWindow => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for its native bindings
    const exports = native._linkedBinding?.(binding);
    const Window = exports?.[name];
    if (exports === undefined || !isWindowClass(Window)) throw new Error(`Electron has no ${name} to keep hidden`);
    // A window that is not fullscreenable never goes full screen, whatever asks: Electron checks that first.
    const shown = { show: false, fullscreen: false, fullscreenable: false, simpleFullscreen: false, kiosk: false };
    const hidden = new Proxy(Window, {
      construct: (target, [options], newTarget) => Reflect.construct(target, [{ ...options, ...shown }], newTarget),
    });
    exports[name] = hidden;
    // `new window.constructor()` reaches the class too.
    Window.prototype.constructor = hidden;
    return hidden;
  };
  const browserWindow = replace('electron_browser_window', 'BrowserWindow');
  const baseWindow = replace('electron_browser_base_window', 'BaseWindow');
  if (electron.BrowserWindow !== browserWindow || electron.BaseWindow !== baseWindow) throw new Error('Electron read its window classes before the engine could replace them');
  const window = baseWindow.prototype;
  for (const method of ['show', 'showInactive', 'focus', 'moveTop', 'moveAbove', 'maximize', 'minimize', 'restore', 'setFullScreen', 'setFullScreenable', 'setSimpleFullScreen', 'setKiosk'] satisfies (keyof Electron.BaseWindow)[]) {
    window[method] = () => undefined;
  }
  // macOS disables a window by attaching a sheet to it, which puts the window and the sheet on screen: it stays enabled.
  if (process.platform === 'darwin') window.setEnabled = () => undefined;
  const { setVisibleOnAllWorkspaces } = window;
  // macOS shows the app in the Dock again unless told not to.
  window.setVisibleOnAllWorkspaces = function (this: Electron.BaseWindow, visible, options) {
    setVisibleOnAllWorkspaces.call(this, visible, { ...options, skipTransformProcessType: true });
  };
  const setters = {
    fullScreen: 'setFullScreen',
    fullScreenable: 'setFullScreenable',
    simpleFullScreen: 'setSimpleFullScreen',
    kiosk: 'setKiosk',
    visibleOnAllWorkspaces: 'setVisibleOnAllWorkspaces',
  } satisfies Record<string, keyof Electron.BaseWindow>;
  for (const [property, method] of Object.entries(setters)) {
    const descriptor = Object.getOwnPropertyDescriptor(window, property);
    if (descriptor?.get === undefined) throw new Error(`Electron has no ${property} property to keep hidden`);
    // Before Electron 45, the property is defined in JavaScript, cannot be redefined, and its setter calls the method.
    if (descriptor.configurable === true) {
      Object.defineProperty(window, property, {
        ...descriptor,
        set(this: Electron.BaseWindow, value: boolean) {
          this[method](value);
        },
      });
    } else if (!String(descriptor.set).includes(method)) {
      throw new Error(`Electron's ${property} property no longer sets the window through ${method}`);
    }
  }
  const { app } = electron;
  // `-run-dialog` is the internal event Electron's own handler opens the message box from. The engine attaches every
  // page target, a window's page, a view's, and an offscreen window's, and answers their dialogs; a <webview> guest is
  // not a page target, and keeps Electron's message box. An error thrown once the app runs would open Electron's error
  // box, a window, so the handler is checked for here.
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for its native bindings
  const webContents = native._linkedBinding?.('electron_browser_web_contents').WebContents;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for the method that adds the handler
  if (typeof webContents !== 'function' || !String(webContents.prototype._init).includes('-run-dialog')) {
    throw new Error('Electron no longer opens a page\'s dialogs from the handler the engine removes');
  }
  app.on('web-contents-created', (_event, contents) => {
    const type = contents.getType();
    if (type === 'window' || type === 'browserView' || type === 'offscreen') contents.removeAllListeners('-run-dialog');
  });
  // Electron's own handler opens an error box, a window, for an error the main process does not catch, unless another
  // handler listens. Its replacement keeps that rule, and writes the error to stderr instead, whatever was thrown, the
  // error itself last, since a launch that fails quotes the last lines. It writes through the console the app started
  // with: an app that sends its console to a file would leave a failed launch nothing to quote, and one whose console
  // throws would end the process.
  const writeError = console.error.bind(console);
  const [errorBox, ...others] = process.listeners('uncaughtException').filter((listener) => String(listener).includes('showErrorBox'));
  if (errorBox === undefined || others.length > 0) throw new Error('Electron no longer opens its error box from the handler the engine replaces');
  process.removeListener('uncaughtException', errorBox);
  process.on('uncaughtException', (error: unknown) => {
    if (process.listenerCount('uncaughtException') > 1) return;
    let report = 'Uncaught exception in the main process, of a value the engine could not describe';
    try {
      const stack = error instanceof Error && error.stack !== undefined ? `${error.stack}\n` : '';
      report = `${stack}Uncaught exception in the main process: ${String(error)}`;
    } catch {
      // A handler that throws ends the process: an object with no prototype, a revoked proxy, or a stack getter that
      // throws gets the fixed line.
    }
    writeError(report);
  });
  app.focus = () => undefined;
  if (app.dock !== undefined) {
    app.show = () => undefined;
    app.dock.hide();
    app.dock.show = () => Promise.resolve();
    const { setActivationPolicy } = app;
    app.setActivationPolicy = (policy) => {
      if (policy !== 'regular') setActivationPolicy.call(app, policy);
    };
  }
}
