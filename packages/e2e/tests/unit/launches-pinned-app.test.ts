/**
 * Which targets an MCP session and explore launch before their first
 * observation: one with no URL whose handle relaunches an app it has, never
 * a browser left with no page to open.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import type { GrammarVerb, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { launchesPinnedApp } from '@e2e-dev/core/lib/config/targets';
import type { TargetApp } from '@e2e-dev/core/lib/types';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { idleStart } from '../helpers/fake-engine.ts';

/** A target whose engine pins the app its bundle id or path names, as a device engine's `validate` does. */
function target(app?: TargetApp) {
  const engine = defineEngine({
    name: 'toy',
    version: '1.0.0',
    platform: 'toy',
    start: idleStart,
    validate: (declared) => {
      const pinned = declared.bundleId ?? declared.appPath;
      return typeof pinned === 'string' ? { appIdentity: pinned } : {};
    },
  });
  const config = resolveConfig({ targets: [{ name: 'toy', engine, ...(app === undefined ? {} : { app }) }], cache: 'off' }, { projectRoot: process.cwd(), env: {} });
  return config.targets[0]!;
}

/** A session whose handle restarts, or not, and answers `verbs`. */
function session(canOpen: boolean, verbs: readonly GrammarVerb[]): Pick<TargetSession, 'app' | 'verbs'> {
  const app: Partial<TargetSession['app']> = { hasOpen: canOpen };
  return { app: app as TargetSession['app'], verbs: new Set(verbs) };
}

const browser = session(true, ['navigate']);

describe('launchesPinnedApp', () => {
  it('uses openApp for a configured URL when the handle cannot navigate', () => {
    expect(launchesPinnedApp(target({ url: 'https://app.example.com' }), session(true, []))).toBe(true);
  });

  it('leaves a browser with no URL alone: it restarts, but has nothing to open', () => {
    expect(launchesPinnedApp(target(), browser)).toBe(false);
  });

  it('launches the app a device target pins, though the handle navigates to links', () => {
    expect(launchesPinnedApp(target({ bundleId: 'com.example.app' }), browser)).toBe(true);
    expect(launchesPinnedApp(target({ appPath: 'build/App.app' }), browser)).toBe(true);
  });

  it('launches the app of a handle that cannot navigate, which its openApp launches itself', () => {
    expect(launchesPinnedApp(target(), session(true, []))).toBe(true);
  });

  it('opens the URL of a target that has one, and launches nothing on a handle with no openApp', () => {
    expect(launchesPinnedApp(target({ url: 'https://app.example.com' }), browser)).toBe(false);
    expect(launchesPinnedApp(target({ bundleId: 'com.example.app' }), session(false, ['navigate']))).toBe(false);
  });
});
