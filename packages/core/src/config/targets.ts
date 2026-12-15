import type { Engine } from '../engine/index.ts';
import type { ResolvedApp } from './app.ts';

export interface ResolvedTarget {
  readonly name: string;
  readonly platform: string;
  /** The engine that drives the target, as the config declared it. */
  readonly engine: Engine;
  readonly app: ResolvedApp;
}

/** A safe artifact path segment: the filename alphabet, and never `.` or `..`, which would name a directory's self or parent. */
export const TARGET_NAME_PATTERN = /^(?!\.+$)[A-Za-z0-9_.-]+$/;

/** A target's name: its own, else its engine's platform, so one unnamed target per platform needs none. */
export function targetName(target: { readonly name?: unknown }, platform: string): unknown {
  return target.name === undefined ? platform : target.name;
}
