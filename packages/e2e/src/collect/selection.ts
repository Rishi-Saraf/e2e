import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';

/** A selection document or the path to one, relative to the project root. */
export type FileSelection = { readonly include: readonly string[] } | string;

/** Read on each collection, including a watch rerun. Parse errors can quote the document. */
async function readSelection(filename: string): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(filename);
  } catch {
    throw new ConfigurationError('INVALID_CONFIG', `could not read selection file ${filename}`);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ConfigurationError('INVALID_CONFIG', `selection file ${filename} is not valid UTF-8 JSON`);
  }
}

/** Match only exact paths from discovery. A stale path must never select a file with the same name elsewhere. */
export async function includedFiles(source: FileSelection, projectRoot: string, discovered: readonly string[]): Promise<ReadonlySet<string>> {
  const document: unknown = typeof source === 'string' ? await readSelection(path.resolve(projectRoot, source)) : source;
  const location = typeof source === 'string' ? ` in ${source}` : '';
  if (!isPlainObject(document) || Object.keys(document).length !== 1 || !Array.isArray(document.include)) {
    throw new ConfigurationError('INVALID_CONFIG', `selection${location} must be an object with only an "include" array of test file paths`);
  }
  const known = new Set(discovered);
  const included = new Set<string>();
  for (const [index, file] of document.include.entries()) {
    if (typeof file !== 'string' || !known.has(file)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `selection.include[${index}]${location} must name a discovered test file exactly. Use the project-relative file from e2e list --reporter json`,
      );
    }
    included.add(file);
  }
  return included;
}
