/**
 * The files an app downloads, as an attempt keeps them: each one the engine
 * reported (a `download` event) streamed under the attempt's artifact
 * directory and registered there, a text download redacted against the
 * session's secret ledger before it is written, so the sink never scans it
 * again.
 */

import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { TargetSession } from '../engine/surface.ts';
import { writeBlob } from '../internal/blob.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { redactDownloadBlob } from './artifacts.ts';
import type { ArtifactSink } from './client.ts';

/**
 * The extensions a download keeps, so its media type (and whether it is text
 * to scan) reads off its name. Only these: the page chose the suggested
 * name, and an extension of its own (`report.sk_live_...`) would carry what
 * the page put there into a report path. Any other keeps no extension.
 */
const KEPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.7z', '.avif', '.bin', '.bmp', '.bz2', '.css', '.csv', '.doc', '.docx', '.epub', '.gif', '.gz', '.htm', '.html', '.ics', '.jpeg', '.jpg',
  '.js', '.json', '.jsonl', '.log', '.md', '.mov', '.mp3', '.mp4', '.ndjson', '.odp', '.ods', '.odt', '.ogg', '.pdf', '.png', '.ppt', '.pptx',
  '.rtf', '.svg', '.tar', '.tgz', '.tif', '.tiff', '.tsv', '.txt', '.vcf', '.wav', '.webm', '.webp', '.xls', '.xlsx', '.xml', '.xz', '.yaml',
  '.yml', '.zip',
]);

/**
 * The extension a download keeps: one on the allowlist, in lower case, else
 * none. A name that is only an allowlisted extension (`.txt`) keeps it too:
 * `path.extname` reads that as a dotfile with no extension, and a text
 * download stored without one would skip the secret scan.
 */
function downloadExtension(suggested: string): string {
  const base = path.basename(suggested).toLowerCase();
  if (KEPT_EXTENSIONS.has(base)) return base;
  const extension = path.extname(base);
  return KEPT_EXTENSIONS.has(extension) ? extension : '';
}

/**
 * Sends every download of `session` to `sink`: written to
 * `downloads/NNN.ext`, then registered, then `attach` given its artifact ID.
 * The name is the attempt's own: the page chose the suggested one, and a
 * report path must never carry what the page put there. `NNN` follows the
 * highest number already in the directory, so the members of a serial group,
 * which share it, never write over one another's. `ledger` is the session's,
 * read as each download is written. The session's `settle` waits for the
 * writes.
 */
export function routeDownloads(
  session: TargetSession,
  sink: ArtifactSink,
  captureAttach: () => { readonly stepId: string | undefined; readonly attach: (artifactId: string) => void },
  ledger: () => SecretLedger | undefined,
): void {
  const { downloadSignal } = sink;
  session.downloads.route((download) => {
    // Capture the active step synchronously when the download event fires,
    // before the async Blob write lets `waitForDownload` return.
    const { stepId, attach } = captureAttach();
    return async () => {
      if (downloadSignal?.aborted) return;
      const extension = downloadExtension(download.suggestedFilename ?? '');
      // Named by its extension alone, which is all that says whether it is text to scan.
      const { data, redaction } = await redactDownloadBlob(`download${extension}`, download.data, ledger());
      if (downloadSignal?.aborted) return;
      const relative = await writeNumbered(path.join(sink.dir, 'downloads'), extension, data, downloadSignal);
      attach(sink.register('download', path.join('downloads', relative), { ...(stepId === undefined ? {} : { stepId }), ...(redaction === undefined ? {} : { redaction }) }));
    };
  });
}

/**
 * Writes `data` to the next free `NNN.ext` in `directory`, exclusively:
 * one past the highest number there, and further while a name is taken, so
 * two routes writing into one directory never share a name. Resolves once
 * the file is whole, so registration never measures a file still being
 * written.
 */
async function writeNumbered(directory: string, extension: string, blob: Blob, signal?: AbortSignal): Promise<string> {
  await mkdir(directory, { recursive: true });
  const taken = (await readdir(directory)).map((name) => Number.parseInt(name, 10)).filter((index) => Number.isSafeInteger(index));
  const name = (index: number): string => `${String(index).padStart(3, '0')}${extension}`;
  for (let index = Math.max(0, ...taken) + 1; ; index += 1) {
    try {
      await writeBlob(path.join(directory, name(index)), blob, { exclusive: true, signal });
      return name(index);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}
