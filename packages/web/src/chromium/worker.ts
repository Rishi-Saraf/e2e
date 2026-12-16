/**
 * Worker runtime for the CDP `chromiumEngine`: owns the shared local Chromium
 * process, loads configured init scripts once at worker start, and opens
 * isolated `ChromiumSurface` handles per launch.
 */

import {
  EngineError,
  raceAbort,
  type EngineApp,
  type EngineDisposeOptions,
  type EngineLaunchOptions,
  type EngineRuntime,
  type EngineStartOptions,
} from '@e2e-dev/core/engine';
import type { WebExtension } from '../fixtures.ts';
import { missingLibrariesMessage } from '../host-libraries.ts';
import { ConfiguredInitScripts } from '../init-scripts.ts';
import { missingBrowserLibraries } from '../install.ts';
import { contextSettings, type WebLaunchOptions } from '../options.ts';
import { credentialOrigins } from '../protected-app.ts';
import { cancelled, message } from '../support.ts';
import type { WebSettings } from '../worker.ts';
import { ChromiumBrowserConnection, type ChromiumBrowser } from './browser-process.ts';
import { translateCdpError } from './errors.ts';
import { ChromiumSurface } from './surface.ts';

const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;

/** Worker scope for the local CDP Chromium engine. */
export class ChromiumWorker implements EngineRuntime<WebExtension, WebLaunchOptions> {
  readonly app: EngineApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly credentialScope: ReadonlySet<string>;
  private readonly connection = new ChromiumBrowserConnection();
  private readonly initScripts: ConfiguredInitScripts;
  private readonly handles = new Set<ChromiumSurface>();
  private disposed = false;

  private constructor(
    readonly settings: WebSettings,
    options: EngineStartOptions<unknown>,
  ) {
    this.app = options.app;
    this.projectRoot = options.projectRoot;
    this.headed = options.headed;
    this.credentialScope = credentialOrigins(options.app.origin, settings.credentialOrigins);
    this.initScripts = new ConfiguredInitScripts(settings.initScripts);
  }

  /** Starts a local CDP Chromium worker, loading init scripts and launching the shared browser. */
  static async start(settings: WebSettings, options: EngineStartOptions<unknown>): Promise<ChromiumWorker> {
    const worker = new ChromiumWorker(settings, options);
    const settled = await Promise.allSettled([
      worker.initScripts.load(options.projectRoot),
      contextSettings(settings, options.overrides).dedicatedProcess ? undefined : worker.acquireBrowser(options.signal),
    ]);
    const failed = settled.find((outcome) => outcome.status === 'rejected');
    if (failed !== undefined) {
      await raceAbort(worker.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }), options.signal, 'closing the browser').catch(
        () => undefined,
      );
      throw failed.reason;
    }
    return worker;
  }

  configuredInitScripts(): string[] {
    return this.initScripts.forAttempt();
  }

  async launch(options: EngineLaunchOptions<WebLaunchOptions>): Promise<ChromiumSurface> {
    if (this.disposed) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const handle = await ChromiumSurface.open(this, options);
    if (this.disposed) {
      await handle.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }).catch(() => undefined);
      throw new EngineError('INVALID_STATE', 'the worker was disposed while a handle opened', { retryable: false });
    }
    this.handles.add(handle);
    return handle;
  }

  forget(handle: ChromiumSurface): void {
    this.handles.delete(handle);
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    const tasks = [
      ...[...this.handles].map((handle) => () => handle.dispose({ signal: options.signal })),
      () => raceAbort(this.connection.dispose(), options.signal, 'closing the browser'),
    ];
    let failure: { cause: unknown } | undefined;
    for (const task of tasks) {
      try {
        await task();
      } catch (cause) {
        failure ??= { cause };
      }
    }
    this.handles.clear();
    if (failure !== undefined) throw translateCdpError(failure.cause, 'dispose');
  }

  async acquireBrowser(signal: AbortSignal, connection = this.connection): Promise<ChromiumBrowser> {
    if (signal.aborted) throw cancelled('browser launch cancelled');
    const { settings } = this;
    try {
      return await raceAbort(
        connection.acquire({
          headed: this.headed,
          timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
          chromiumSandbox: settings.chromiumSandbox,
          launch: settings.launch,
        }),
        signal,
        'browser launch',
      );
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      const missing = await missingBrowserLibraries('chromium', process.env, this.headed, { signal });
      const reason = missing.length > 0 ? `${missingLibrariesMessage('chromium', missing)}\nlaunch error: ${message(cause)}` : message(cause);
      throw new EngineError('ENGINE_FAILURE', `browser launch failed: ${reason}`, { retryable: false, cause });
    }
  }
}
