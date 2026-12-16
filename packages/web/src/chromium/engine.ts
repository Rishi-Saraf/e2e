/**
 * Local CDP-based Chromium engine (`chromiumEngine`): implements the `WebEngine`
 * contract directly over the Chrome DevTools Protocol (`--remote-debugging-pipe`)
 * without driving Playwright's `Browser`, `BrowserContext`, or `Page`.
 */

import { ConfigurationError, defineEngine } from '@e2e-dev/core/engine';
import { ownVersion, validateWebApp, validateWebOptions, type WebEngine } from '../engine.ts';
import type { WebExtension } from '../fixtures.ts';
import { contextSettings, type WebLaunchOptions, type WebOptions } from '../options.ts';
import type { WebResource } from '../provider.ts';
import { DEFAULT_VIEWPORT } from '../support.ts';
import { doctorWeb, prepareWeb } from '../worker.ts';
import { ChromiumWorker } from './worker.ts';

/** Creates a local CDP-driven Chromium `WebEngine` with isolated browser contexts per launch. */
export function chromiumEngine(options: WebOptions = {}): WebEngine {
  if (options.browser !== undefined && options.browser !== 'chromium') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `chromiumEngine() supports only local chromium, got ${typeof options.browser === 'string' ? JSON.stringify(options.browser) : 'a browser provider'}`,
    );
  }
  if (options.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'chromiumEngine() launches local Chromium; remote connect is not handled here yet',
    );
  }
  const { settings, mode } = validateWebOptions(options);
  return defineEngine<WebResource, 'web', WebExtension, WebLaunchOptions>({
    name: 'web',
    version: ownVersion(),
    platform: 'web',
    validate: (app, validateOptions) => {
      contextSettings(settings, validateOptions.overrides);
      validateWebApp(app, validateOptions, options, mode);
    },
    replayProfile: (overrides) => {
      const { viewport, locale, timezoneId } = contextSettings(settings, overrides);
      const defaultSize = viewport?.width === DEFAULT_VIEWPORT.width && viewport.height === DEFAULT_VIEWPORT.height;
      if (defaultSize && locale === undefined && timezoneId === undefined) return undefined;
      return { browser: 'chromium', viewport, locale, timezoneId };
    },
    provision: (prepareOptions) => prepareWeb(settings, prepareOptions),
    doctor: (doctorOptions) => doctorWeb(settings, doctorOptions),
    start: (startOptions) => ChromiumWorker.start(settings, startOptions),
  });
}
