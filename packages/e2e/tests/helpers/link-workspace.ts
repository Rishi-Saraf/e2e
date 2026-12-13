/** Shared workspace linking helpers for standalone CLI and SDK integration tests. */

import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Links workspace packages into `dir`'s node_modules: the runner as `e2e`, everything else under `@e2e-dev`. */
export function linkWorkspacePackages(dir: string, ...names: readonly string[]): void {
  for (const name of names) {
    const target = path.join(dir, 'node_modules', ...(name === 'e2e' ? [name] : ['@e2e-dev', name]));
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(path.resolve(PACKAGE_ROOT, '..', name), target, 'junction');
  }
}

/** Links provider or tooling packages (such as `ai` or `@types`) from this package's own node_modules into `dir`. */
export function linkPackageModules(dir: string, ...names: readonly string[]): void {
  for (const name of names) {
    const target = path.join(dir, 'node_modules', name);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(path.join(PACKAGE_ROOT, 'node_modules', name), target, 'junction');
  }
}
