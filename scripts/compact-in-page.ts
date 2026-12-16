/**
 * Compacts compiled in-page JavaScript modules in place at build time using
 * `@swc-next/transformer` (stripping comments and redundant whitespace).
 *
 * Engines serialize functions from `in-page/` with `Function.prototype.toString()`
 * and send that source into every browser document. Compacting the emitted `.js`
 * files during `build` cuts wire traffic and browser parse time with zero runtime
 * dependency while leaving `.d.ts` files (and their JSDoc) untouched.
 *
 * Usage: `node ../../scripts/compact-in-page.ts dist/in-page`, from a package directory.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from '@swc-next/transformer';

/** Compacts one JavaScript source string by stripping comments and printing compact code. */
export function compactJavaScript(source: string, filename = 'in-page.js'): string {
  const output = transformSync(source, {
    filename,
    comments: 'none',
    parser: { lang: 'js', sourceType: 'module', comments: 'none' },
    generator: { minify: true },
  });
  const errors = output.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  if (errors.length > 0) {
    throw new Error(`failed to compact ${filename}:\n${errors.map((diagnostic) => diagnostic.message).join('\n')}`);
  }
  return output.code;
}

/** Collects every `.js` file at or under `target`. */
function collectJsFiles(target: string, into: string[] = []): string[] {
  const stat = statSync(target);
  if (stat.isFile()) {
    if (target.endsWith('.js')) into.push(target);
    return into;
  }
  if (!stat.isDirectory()) return into;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, into);
    else if (entry.isFile() && entry.name.endsWith('.js')) into.push(full);
  }
  return into;
}

/** Compacts every `.js` file under each path in `targets` in place. */
export function compactPaths(targets: readonly string[]): number {
  let count = 0;
  for (const target of targets) {
    for (const file of collectJsFiles(target)) {
      const source = readFileSync(file, 'utf8');
      writeFileSync(file, compactJavaScript(source, file));
      count += 1;
    }
  }
  return count;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    process.stderr.write('Usage: node scripts/compact-in-page.ts <file-or-dir> [...]\n');
    process.exit(2);
  }
  compactPaths(targets);
}
