/**
 * The CSS media features the BiDi engine emulates: one set of values from
 * `bidi({ colorScheme, reducedMotion })` for every context, and the same names
 * on `context.emulateMedia()` for the rest of one.
 */

import type { Emulation } from 'webdriver-bidi-protocol';

/** User preferences a page reads through `@media` rules and `matchMedia`, as `@e2e-dev/web` sets them. */
export interface BidiMedia {
  /** `prefers-color-scheme`: `'light'`, `'dark'`, or `'no-preference'`. */
  readonly colorScheme?: 'light' | 'dark' | 'no-preference';
  /** `prefers-reduced-motion`: `'reduce'` or `'no-preference'`. */
  readonly reducedMotion?: 'reduce' | 'no-preference';
}

const MEDIA_VALUES = {
  colorScheme: ['light', 'dark', 'no-preference'],
  reducedMotion: ['reduce', 'no-preference'],
} as const satisfies { readonly [Key in keyof BidiMedia]-?: readonly NonNullable<BidiMedia[Key]>[] };

/** The feature names `BidiMedia` takes, for unknown-key checks. */
export const MEDIA_KEYS = Object.keys(MEDIA_VALUES) as readonly (keyof BidiMedia)[];

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  return Array.isArray(value) ? 'an array' : `a ${typeof value}`;
}

/** Why one feature's value is refused, naming it the way `where` does; undefined when valid or unset. */
export function mediaProblem(where: (key: keyof BidiMedia) => string, key: keyof BidiMedia, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const allowed: readonly string[] = MEDIA_VALUES[key];
  if (typeof value === 'string' && allowed.includes(value)) return undefined;
  const names = allowed.map((name) => JSON.stringify(name));
  return `${where(key)} must be ${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} or ${names.at(-1)}, got ${describeValue(value)}`;
}

/** The step label of a `context.emulateMedia` call. */
export function mediaLabel(media: unknown): string {
  if (typeof media !== 'object' || media === null) return '';
  return MEDIA_KEYS.flatMap((key) => {
    const value: unknown = Reflect.get(media, key);
    return typeof value === 'string' && mediaProblem(String, key, value) === undefined ? [`${key}: ${value}`] : [];
  }).join(', ');
}

/** Translates `BidiMedia` into WebDriver BiDi `emulation.setMediaFeaturesOverride` features. */
export function toBidiMediaFeatures(media: BidiMedia): Emulation.MediaFeatures | undefined {
  const features: Emulation.MediaFeatures = {};
  let any = false;
  if (media.colorScheme !== undefined) {
    features['prefers-color-scheme'] = media.colorScheme === 'no-preference' ? null : media.colorScheme;
    any = true;
  }
  if (media.reducedMotion !== undefined) {
    features['prefers-reduced-motion'] = media.reducedMotion;
    any = true;
  }
  return any ? features : undefined;
}
