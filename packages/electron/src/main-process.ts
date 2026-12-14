/**
 * The app's main process, reached over the Node inspector it opens with
 * `--inspect`: where `app.evaluate` runs, and where the main process's
 * console is read. An app that opens no inspector has none of this.
 */

import { answerWithin } from './budget.ts';
import { Connection, webSocketTransport } from './cdp/connection.ts';
import { consoleText } from './console-text.ts';
import { callForPlainData, checkJsonArgument, describeException, functionSource } from './evaluate.ts';
import type { ElectronMainModule } from './fixtures.ts';

/** One line the main process wrote to its console. */
export type MainConsole = (type: string, text: string) => void;

export class MainProcess {
  private module: Promise<string> | undefined;

  private constructor(private readonly connection: Connection) {}

  /**
   * Connects to the inspector at `url` and starts reading the main process's
   * console. With `hidden`, the app's code is held at its start
   * (`--inspect-brk`): `keepHidden` runs first, then the app's code.
   */
  static async connect(url: string, timeoutMs: number, onConsole: MainConsole, hidden = false): Promise<MainProcess> {
    const connection = new Connection(await webSocketTransport(url, timeoutMs));
    const { root } = connection;
    root.on('Runtime.consoleAPICalled', (event) => {
      // Context 0 is the inspector's own; the app's console calls come from its default context.
      if (event.executionContextId !== 0) onConsole(event.type, consoleText(event.args));
    });
    const main = new MainProcess(connection);
    try {
      await root.send('Runtime.enable');
      if (hidden) await main.startHidden(timeoutMs);
    } catch (cause) {
      connection.close();
      throw cause;
    }
    return main;
  }

  /** Lets the app's code run, which `--inspect-brk` holds at its first line, once `keepHidden` ran. */
  private async startHidden(timeoutMs: number): Promise<void> {
    const { root } = this.connection;
    const paused = new Promise<true>((resolve) => {
      root.on('Debugger.paused', () => resolve(true));
    });
    await root.send('Debugger.enable');
    await root.send('Runtime.runIfWaitingForDebugger');
    if ((await answerWithin(paused, timeoutMs)) === undefined) throw new Error(`the main process did not stop before the app's code within ${timeoutMs}ms`);
    // Called without awaiting a promise, unlike `evaluate`: no promise settles while the main process is stopped.
    const objectId = await this.electronModule();
    const { exceptionDetails } = await root.send('Runtime.callFunctionOn', { objectId, functionDeclaration: keepHidden.toString(), arguments: [{ objectId }] });
    if (exceptionDetails !== undefined) throw new Error(describeException(exceptionDetails));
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
 * every window starts hidden whatever its `show` option says, and the calls
 * that would show one or bring the app forward do nothing. `maximize` still
 * resizes the window, which is hidden again at once. A page's `alert` or
 * `confirm` opens no native message box, which would show its window: the
 * engine answers it over the DevTools protocol. The app leaves the macOS Dock
 * for good. Electron's exports are getters that cannot be replaced, so the
 * window classes are replaced in its native bindings, which its own code
 * reads on first use, the windows `window.open` creates included: a proxy
 * that adds `show: false`, keeping the class's prototype, statics, and
 * `instanceof`. The prototype comes from the binding too: Electron exports
 * `BaseWindow` only from version 30.
 */
function keepHidden(electron: ElectronMainModule): void {
  const native = process as { _linkedBinding?: (name: string) => Record<string, typeof Electron.BaseWindow | undefined> };
  const replace = (binding: string, name: string): typeof Electron.BaseWindow => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Electron's own name for its native bindings
    const exports = native._linkedBinding?.(binding);
    const Window = exports?.[name];
    if (exports === undefined || Window === undefined) throw new Error(`Electron has no ${name} to keep hidden`);
    exports[name] = new Proxy(Window, {
      construct: (target, [options], newTarget) => Reflect.construct(target, [{ ...options, show: false }], newTarget),
    });
    return Window;
  };
  replace('electron_browser_window', 'BrowserWindow');
  const window = replace('electron_browser_base_window', 'BaseWindow').prototype;
  for (const method of ['show', 'showInactive', 'focus', 'moveTop', 'setFullScreen', 'setKiosk'] satisfies (keyof Electron.BaseWindow)[]) {
    window[method] = () => undefined;
  }
  const { maximize } = window;
  window.maximize = function (this: Electron.BaseWindow) {
    maximize.call(this);
    this.hide();
  };
  const { app } = electron;
  // `-run-dialog` is the internal event Electron's own handler opens the message box from.
  app.on('web-contents-created', (_event, contents) => contents.removeAllListeners('-run-dialog'));
  app.focus = () => undefined;
  app.show = () => undefined;
  if (app.dock !== undefined) {
    app.dock.hide();
    app.dock.show = () => Promise.resolve();
  }
}
