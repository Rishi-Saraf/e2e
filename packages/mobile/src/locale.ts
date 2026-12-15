/**
 * The locale `context.setLocale` takes, and the one agent-device reports the
 * device held before a change, which the engine puts back when the attempt
 * ends.
 */

import { TestError } from '@e2e-dev/core/engine';

/**
 * A language, an optional script, and an optional region: the parts both
 * platforms keep. iOS turns the tag into `AppleLocale` by its last subtag, so
 * a variant or an extension would be read as the region, and Android's
 * system locale list drops neither consistently.
 */
const LOCALE_SHAPE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

/**
 * The canonical BCP 47 form of a `context.setLocale` argument (`'fr-fr'` is
 * `'fr-FR'`), or `INVALID_ARGUMENT` before any device command.
 */
export function requireLocale(locale: unknown): string {
  const shown = typeof locale === 'string' ? JSON.stringify(locale) : typeof locale;
  let canonical: string | undefined;
  if (typeof locale === 'string') {
    try {
      canonical = Intl.getCanonicalLocales(locale)[0];
    } catch {
      canonical = undefined;
    }
  }
  if (canonical === undefined || !LOCALE_SHAPE.test(canonical)) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `context.setLocale: locale must be a BCP 47 tag of a language, an optional script, and an optional region, such as 'fr-FR' or 'zh-Hans-CN', got ${shown}`,
    );
  }
  return canonical;
}

/**
 * The locale agent-device reports the device held before a `settings locale`
 * change, or `null` when it reports none: an iOS simulator with no override,
 * or an Android device with no system locale list. `null` is restored with
 * agent-device's `reset`.
 */
export function previousLocale(result: Readonly<Record<string, unknown>>): string | null {
  const previous = result.previousLocale;
  return typeof previous === 'string' && previous.length > 0 ? previous : null;
}
