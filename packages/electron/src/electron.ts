import { types } from 'node:util';
import { rejectUnknownOptions, timeoutOption, ConfigurationError, TestError, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { DialogHandler } from './dialogs.ts';
import { holdsSecret } from './fixture-arguments.ts';
import type { ElectronApp, ElectronContextMembers, ElectronExtension, ElectronMainModule, ElectronMenu, ElectronMetadata } from './fixtures.ts';
import { createKeyboard } from './input-members.ts';
import { createScreenMembers } from './screen-members.ts';
import type { ElectronSurface } from './surface.ts';

/** Bind process operations to the app, shared events to the context and window operations to each screen. */
export function electronExtension(surface: ElectronSurface, step: EngineStepFactory): ElectronExtension {
  const evaluate = step({ name: 'app.evaluate' }, async (call, fn: (electron: ElectronMainModule, arg: unknown) => unknown, arg: unknown) => {
    // A serialized secret would expose its name and purpose to the main process.
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'app.evaluate cannot take a secret as its argument: resolve the value in the test and pass a string, or keep it out of the main process');
    return await surface.evaluate(fn, arg, call);
  });
  const menu: ElectronMenu = {
    items: step({ name: 'app.menu.items' }, (call) => surface.menuItems(call)),
    click: step(
      { name: 'app.menu.click', label: (path: readonly (string | RegExp)[]) => (Array.isArray(path) ? path.map(String).join(' > ') : ''), timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options) },
      async (call, path: readonly (string | RegExp)[], options?: { readonly timeout?: number }) => {
        rejectUnknownOptions('app.menu.click', options, ['timeout']);
        // `Array.from` reads a hole as undefined, which `every` would skip.
        if (!Array.isArray(path) || path.length === 0 || !Array.from(path).every(isPattern)) {
          throw new TestError('INVALID_ARGUMENT', `app.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']`);
        }
        await surface.clickMenu(path, call);
      },
    ),
  };
  const app = {
    get userDataDir() {
      return surface.dataDirectory();
    },
    evaluate: <R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (electron: ElectronMainModule, arg: unknown) => unknown, arg) as Promise<R>,
  } as Pick<ElectronApp, 'userDataDir' | 'menu' | 'evaluate'>;
  // Off macOS `app.menu` stays callable (throwing UNSUPPORTED_CAPABILITY) while non-enumerable so MCP omits unusable macOS-only calls.
  Object.defineProperty(app, 'menu', { value: menu, enumerable: process.platform === 'darwin' });
  const context: ElectronContextMembers = {
    waitForDownload: step({ name: 'context.waitForDownload', timeout: (_trigger, options?: { readonly timeout?: number }) => timeoutOption(options) }, async (call, trigger: () => Promise<void>, options?: { readonly timeout?: number }) => {
      rejectUnknownOptions('context.waitForDownload', options, ['timeout']);
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.waitForDownload() takes the function that starts the download');
      const file = await surface.waitForDownload(trigger, call);
      return { path: file.path, suggestedFilename: file.suggestedFilename };
    }),
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "context.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
  };
  return {
    context,
    metadata: electronMetadata(surface),
    app,
    screen: (screen, screenStep) => createScreenMembers(surface, screen, screenStep),
    keyboard: (_core, screenStep) => createKeyboard(surface, screenStep),
  };
}

/** `context.metadata` for one handle: the versions its last launch reported, else the installed binary's, read on each access. */
function electronMetadata(surface: ElectronSurface): ElectronMetadata {
  const fact = (name: string): string | undefined => {
    const value = surface.info()[name];
    return value === undefined || value === '' ? undefined : value;
  };
  return {
    get version() {
      return fact('electron');
    },
    get chromium() {
      return fact('chromium');
    },
  };
}

/** Menu paths accept strings and regular expressions from any realm. */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}
