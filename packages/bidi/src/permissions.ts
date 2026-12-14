/**
 * A bidi target's `app.permissions`: the browser permissions every page of a
 * context holds, or `'all'` for every one its browser grants. Granted via
 * WebDriver BiDi `permissions.setPermission` on each user context.
 */

import { ConfigurationError, rejectUnknownKeys, type AppPermissionState } from '@e2e-dev/core/engine';
import type { BrowserName } from './install/index.ts';
import { BidiError, type BidiConnection } from './protocol/connection.ts';

/** The permission names `@e2e-dev/web` grants on each browser. */
const BROWSER_PERMISSIONS = {
  chromium: [
    'accelerometer', 'ambient-light-sensor', 'background-sync', 'camera', 'clipboard-read', 'clipboard-write',
    'geolocation', 'gyroscope', 'local-fonts', 'local-network-access', 'magnetometer', 'microphone', 'midi',
    'midi-sysex', 'notifications', 'payment-handler', 'screen-wake-lock', 'storage-access',
  ],
  firefox: ['geolocation', 'local-network-access', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock'],
} as const satisfies Record<BrowserName, readonly string[]>;

function isPermissionState(state: unknown): state is AppPermissionState {
  return state === 'grant' || state === 'deny' || state === 'reset';
}

/**
 * Checks `app.permissions`: `'all'`, or an object of permission name to
 * `'grant'`, matching `@e2e-dev/web`'s rules.
 */
export function validatePermissions(browser: BrowserName, declared: unknown): void {
  const where = 'app.permissions';
  if (declared === undefined || declared === 'all') return;
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} must be 'all' or an object of permission name to grant, deny, or reset`);
  }
  const permissions = Object.fromEntries(Object.entries(declared).filter(([, state]) => state !== undefined));
  for (const [name, state] of Object.entries(permissions)) {
    if (!isPermissionState(state)) {
      throw new ConfigurationError('INVALID_CONFIG', `${where}.${name} must be grant, deny, or reset, got ${JSON.stringify(state)}`);
    }
  }
  rejectUnknownKeys(`${where} on ${browser}`, permissions, BROWSER_PERMISSIONS[browser]);
  for (const [name, state] of Object.entries(permissions)) {
    if (state !== 'grant') {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where}.${name} is ${String(state)}, but a bidi() target only grants; leave the permission out instead`,
      );
    }
  }
}

/** The permission names granted for `permissions` on `browser`. */
export function grantedPermissions(browser: BrowserName, permissions: unknown): readonly string[] {
  if (permissions === 'all') return BROWSER_PERMISSIONS[browser];
  if (typeof permissions !== 'object' || permissions === null) return [];
  return Object.entries(permissions)
    .filter(([, state]) => state === 'grant')
    .map(([name]) => name);
}

/** Maps a permission name to its W3C WebDriver BiDi permission descriptor. */
function descriptorOf(name: string): { readonly name: string; readonly [extra: string]: unknown } {
  if (name === 'midi-sysex') return { name: 'midi', sysex: true };
  return { name };
}

/**
 * Grants `names` for `origin` in `userContext` through `permissions.setPermission`.
 * Under `'all'` (`skipUnknown`), a permission the browser does not recognize is skipped;
 * a named permission propagates the browser's refusal.
 */
export async function applyPermissions(
  connection: BidiConnection,
  userContext: string,
  origin: string,
  names: readonly string[],
  skipUnknown: boolean,
): Promise<void> {
  if (names.length === 0) return;
  await Promise.all(
    names.map(async (name) => {
      try {
        await connection.send('permissions.setPermission', {
          descriptor: descriptorOf(name),
          state: 'granted',
          origin,
          userContext,
        });
      } catch (cause) {
        if (skipUnknown && cause instanceof BidiError && (cause.error === 'invalid argument' || cause.error === 'unsupported operation')) {
          return;
        }
        throw cause;
      }
    }),
  );
}
