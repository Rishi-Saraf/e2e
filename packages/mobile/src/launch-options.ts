/** The options `app.open()` and `screen.navigate()` take on a device, checked before anything reaches it. */

import { obj } from './objects.ts';
import { rejectUnknownOptions, TestError } from '@e2e-dev/core/engine';
import type { MobileNavigateOptions } from './fixtures.ts';
import type { AppLaunchOptions } from './surface.ts';

/** `app.open()`'s options without its timeout, which the step spends. */
export function openOptions(given: unknown): AppLaunchOptions {
  const options = given as AppLaunchOptions | undefined;
  rejectUnknownOptions('app.open', options, ['app', 'restart', 'launchArguments', 'permissions']);
  if (options?.app !== undefined && (typeof options.app !== 'string' || options.app.trim() === '')) {
    throw new TestError('INVALID_ARGUMENT', 'app.open({ app }) takes a bundle id, package, or display name');
  }
  return options ?? {};
}

/** `screen.navigate()`'s options without its timeout, which the step spends. */
export function navigateOptions(options: MobileNavigateOptions | undefined): { readonly app?: string } {
  rejectUnknownOptions('screen.navigate', options, ['timeout', 'app']);
  if (options?.app !== undefined && (typeof options.app !== 'string' || options.app.trim() === '')) {
    throw new TestError('INVALID_ARGUMENT', 'screen.navigate(url, { app }) takes a bundle id, package, or display name');
  }
  return obj({ app: options?.app });
}
