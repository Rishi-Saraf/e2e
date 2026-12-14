/**
 * The desktop engine for e2e: a desktop body built with the public
 * `defineEngine`, validated by the same rules and graded by the same
 * capabilities as any other engine. Core imports nothing from here; this
 * package imports the contract from `@e2e-dev/core/engine` and adds
 * its members to `context` the way the browser engine adds its own.
 */

import { createRequire } from 'node:module';
import {
  defineEngine,
  EngineError,
  revocableHandle,
  rejectUnknownOptions,
  type EngineHandle,
  type EngineSessionHandle,
  type LocatorActionKind,
  type PointerActionKind,
} from '@e2e-dev/core/engine';
import { validateDesktopApp } from './app.ts';
import type { AppOpenOptions } from '@e2e-dev/core';
import { loadNativeDriver, type DesktopDriver } from './driver.ts';
import type { DesktopExtension } from './fixtures.ts';
import { hostPlatform, requireSupportedOS, resolveOptions, unsupportedPlatform, type DesktopOptions, type DesktopPlatform, type ResolvedDesktopOptions } from './options.ts';
import { DesktopSurface } from './surface.ts';

/**
 * What `perform` honors without physical input: the accessibility API (UI
 * Automation on Windows), and keys sent into the app's own event queue (its
 * window's message queue on Windows), which reach its key window while it
 * stays in the background. On Windows a key combo with a modifier (other than
 * Shift with a letter) needs the real keyboard, so the driver refuses it
 * without physical input.
 */
const ACTIONS: readonly LocatorActionKind[] = ['tap', 'secondaryTap', 'fill', 'clear', 'check', 'uncheck', 'focus', 'scrollIntoView', 'selectOption', 'swipe', 'press'];

/** What physical input adds: a double click and the pointer over a control, which need the real pointer, and taps at a point. */
const PHYSICAL_ACTIONS: readonly LocatorActionKind[] = [...ACTIONS, 'doubleTap', 'hover'];
const PHYSICAL_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'secondaryTap', 'hover'];

/** What `prepare` hands the one worker: nothing, since it drives this machine's own screen. */
export type DesktopWorkerData = Readonly<Record<string, never>>;

/** One context open on a desktop worker. Its operations fail with `INVALID_STATE` once it is disposed. */
export type DesktopHandle = EngineSessionHandle<DesktopExtension>;

/**
 * The handle `desktop()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface DesktopEngine<Platform extends string = string> extends EngineHandle<DesktopWorkerData, Platform, DesktopExtension> {}

/**
 * Creates one desktop engine: it drives the target's app on this machine,
 * a macOS or a Windows one, one worker and one context at a time. Its
 * platform label is the OS the config loads on (`macos` or `windows`), so a
 * test's `platforms` picks the OS it runs on. A test launches the app with
 * `app.open()`; every context ends with the app quit. A config that names it
 * loads on any OS, and its other targets run elsewhere when `--target` picks
 * them; a run that includes this target stops before any test starts on any
 * other OS.
 */
export function desktop(options: DesktopOptions = {}): DesktopEngine<DesktopPlatform> {
  // Off macOS and Windows the label is never used: the run stops in `prepare`.
  return defineDesktop(resolveOptions(options), hostPlatform() ?? 'macos', loadNativeDriver, true);
}

/** `desktop()` over options already resolved and a given driver loader; tests pass a scripted one. */
export function defineDesktop(
  resolved: ResolvedDesktopOptions,
  platform: DesktopPlatform,
  loadDriver: () => DesktopDriver,
  checkHost = false,
): DesktopEngine<DesktopPlatform> {
  return defineEngine<DesktopWorkerData, DesktopPlatform, DesktopExtension>({
    name: 'desktop',
    version: ownVersion(),
    platform,
    validate: (app, validateOptions) => validateDesktopApp(app, validateOptions, platform),
    doctor: async (doctorOptions) =>
      checkHost && hostPlatform() === undefined
        ? [{ id: 'platform', status: 'fail' as const, message: unsupportedPlatform() }]
        : await new DesktopSurface(resolved, platform, loadDriver).doctor(doctorOptions),
    prepare: async () => {
      if (checkHost) requireSupportedOS();
      // Loaded once in the runner, so a machine without the driver fails before any test starts.
      loadDriver();
      // One worker per target: two would share one screen and one app.
      return { workers: [{}] };
    },
    start: async (startOptions) => {
      if (checkHost) requireSupportedOS();
      const surface = new DesktopSurface(resolved, platform, loadDriver);
      try {
        await surface.start({ ...startOptions, env: process.env });
      } catch (cause) {
        // No worker reaches core to dispose: the private state directory goes here.
        await surface.dispose(startOptions.signal).catch(() => undefined);
        throw cause;
      }
      // Set before the first teardown await, so an open that arrives while the worker ends drives nothing.
      let disposed = false;
      return {
        open: async (openOptions) => {
          if (disposed) throw new EngineError('INVALID_STATE', 'this desktop worker is disposed, so it opens no more contexts', { retryable: false });
          // Before the surface is taken: a cancelled open leaves it free for the next context.
          if (openOptions.signal.aborted) throw new EngineError('CANCELLED', 'opening the desktop handle was cancelled', { retryable: false });
          surface.open(openOptions);
          return openHandle(surface, resolved.physicalInput);
        },
        dispose: ({ signal, timeoutMs }) => {
          disposed = true;
          return surface.dispose(signal, timeoutMs);
        },
      };
    },
  });
}

/**
 * The handle over the worker's one surface, open until disposed: every
 * operation reads the surface through `revocableHandle`, so a disposed
 * handle never reaches the app the worker opens for the next context. Each
 * operation is async so that refusal rejects rather than throws.
 */
function openHandle(surface: DesktopSurface, physical: boolean): DesktopHandle {
  const held = revocableHandle(surface, ({ signal, timeoutMs }) => surface.close(signal, timeoutMs), 'desktop context');
  return {
    observe: async (options, call) => held.value.observe(call, options),
    locate: async (expression, call) => held.value.locate(expression, call),
    perform: async (ref, action, call) => held.value.perform(ref, action, call),
    actions: { kinds: physical ? PHYSICAL_ACTIONS : ACTIONS },
    ...(physical ? { performAt: async (point, action, call) => held.value.performAt(point, action, call), pointerActions: { kinds: PHYSICAL_POINTER_ACTIONS } } : {}),
    info: async () => held.value.info(),
    async openApp(given, call) {
      const options = given as AppOpenOptions | undefined;
      rejectUnknownOptions('app.open', options, ['restart']);
      await held.value.openApp(call, options?.restart);
    },
    closeApp: async (call) => held.value.closeApp(call.signal, call.timeoutMs),
    // Keystrokes into whatever has focus: into the app's event queue, or with `physicalInput` through the real keyboard.
    keyboard: {
      type: async ({ text, replace }, call) => held.value.typeText(text, { replace: replace === true }, call),
      press: async ({ key, modifiers }, call) => held.value.pressKey([...(modifiers ?? []), key].join('+'), call),
    },
    artifacts: {
      screenshot: async (options, call) => new Blob([await held.value.screenshot(options, call)], { type: 'image/png' }),
    },
    // No `open`: only the app opens a window.
    screens: {
      list: async (call) => held.value.screens(call),
      focus: async ({ id }, call) => held.value.activateScreen(id, call),
      close: async ({ id }, call) => held.value.closeScreen(id, call),
    },
    extend: () => ({
      metadata: {
        get driverVersion() {
          return held.value.driverVersion;
        },
      },
    }),
    dispose: (options) => held.dispose(options),
  };
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
