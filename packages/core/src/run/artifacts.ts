/** Attempt-scoped artifact directory and report registration. */

import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { EngineError } from '../engine/contract.ts';
import type { SessionArtifacts } from '../engine/surface.ts';
import { ConfigurationError } from '../internal/errors.ts';
import { writeFileAtomic } from '../internal/atomic-write.ts';
import { joinInside } from '../internal/paths.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { withAbort } from '../internal/time.ts';
import type { ArtifactStore, ArtifactStoreCallOptions, StoredArtifact } from '../types.ts';
import type { ArtifactRegistration, ArtifactSink } from './fixtures.ts';
import type { ArtifactRecord, SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot } from './records.ts';
import { redactsDownloads } from './secrecy.ts';

/**
 * How much of each kind the runner masked. A
 * screenshot masks secure fields at the source; a log passes through the
 * secret redactor. A recording masks nothing: a secure field renders its own
 * dots, but anything else the screen showed is in the frames. A download
 * is whatever the app served. It is `incomplete` unless the sink scanned
 * it for app secrets (see `redactDownload`), so a store exporting only
 * vouched-for artifacts holds it back.
 */
const REDACTION_BY_KIND: Readonly<Record<ArtifactRecord['kind'], ArtifactRecord['redaction']>> = {
  screenshot: 'complete',
  video: 'incomplete',
  download: 'incomplete',
  log: 'complete',
};

/** A session's screenshot capture for `what`; UNSUPPORTED_CAPABILITY when the open handle declares no `artifacts`. */
export function requireScreenshot(artifacts: SessionArtifacts, what: string): NonNullable<SessionArtifacts['screenshot']> {
  const { screenshot } = artifacts;
  if (screenshot === undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${what} needs screenshots, and the handle the engine opened declares no artifacts`);
  return screenshot;
}

/**
 * Where an artifact at `relativePath` under the attempt artifact directory
 * `dir` lives. A path that is absolute or climbs out of `dir` is refused
 * with `ENGINE_FAILURE` before anything reads, moves, or deletes it: the
 * paths here are the ones an engine reported.
 */
export function artifactFile(dir: string, relativePath: string): string {
  const absolute = joinInside(dir, relativePath);
  if (absolute === undefined) {
    throw new EngineError('ENGINE_FAILURE', `artifact path is outside the attempt's artifact directory: ${JSON.stringify(relativePath)}`, { retryable: false });
  }
  return absolute;
}

/** Media types whose bytes are text the secret redactor can rewrite. */
function isTextLike(mediaType: string): boolean {
  return mediaType.startsWith('text/') || mediaType === 'application/json';
}

export interface AttemptArtifacts {
  /** Absolute attempt artifact directory, created eagerly. */
  readonly dir: string;
  /** Report-order artifact records; the sink appends to this array. */
  readonly records: ArtifactRecord[];
  readonly sink: ArtifactSink;
  /**
   * Resolves once every registered file has been measured and hashed.
   * Registration itself is synchronous and cheap; the size and digest of a
   * file (a video can be tens of megabytes) are filled in off the event
   * loop, so awaiting this before the record is read is what makes them
   * complete.
   */
  settle(): Promise<void>;
}

export interface ArtifactObservers {
  /** Called when a screenshot artifact is registered on this sink, while its file is on disk. */
  onScreenshot?: (screenshot: SessionScreenshot) => void | Promise<void>;
  /** Called when a recording of `screen.startRecording` is registered on this sink, while its file is on disk. */
  onRecording?: (recording: SessionRecording) => void | Promise<void>;
  /** Called when a download the app made is registered on this sink, while its file is on disk. */
  onDownload?: (download: SessionDownload) => void | Promise<void>;
  /** Called when a recording of `screen.startRecording` that a hosted service keeps is linked on this sink. */
  onRecordingLink?: (recording: SessionRecordingLink) => void | Promise<void>;
}

/**
 * Creates the artifact directory for one attempt and a sink that registers
 * produced files under report-relative paths, measuring and hashing them
 * asynchronously. With a `store`, each complete artifact is also handed to it
 * right then — as produced, not at run end — and the store's reference lands
 * on the record as `ref`; a provider-hosted link goes to `putLink` the same
 * way, when the store has one.
 */
export function createAttemptArtifacts(options: ArtifactObservers & {
  artifactsRoot: string;
  /** Report path segments, e.g. [resultSegment(result), attempt-N]. */
  segments: readonly string[];
  attemptId: string;
  /** When provided, artifacts are attributed to the currently running step. */
  currentStepId?: () => string | undefined;
  /** Host store every artifact is handed to once complete; undefined keeps files local only. */
  store?: ArtifactStore;
  /**
   * The ledger of the session the attempt runs on, read when a download is
   * registered; undefined (no session open yet) leaves every download as
   * served. If the ledger knows any values, eligible text downloads are
   * scanned before being hashed or stored.
   */
  ledger?: () => SecretLedger | undefined;
  /**
   * Report identity handed to the store with each artifact. `attemptId` is
   * the attempt the REPORT files the artifact under; a serial member's
   * artifacts land on the group attempt's record, so its store identity is the
   * group's id while its own ids (`<attemptId>:artifact:N`) still mint from
   * the member. Defaults to `attemptId`.
   */
  identity?: { readonly runId: string; readonly testId: string; readonly attemptId?: string };
  /** How long each store call may take; only tests shorten it. */
  storeTimeoutMs?: number;
}): AttemptArtifacts {
  const storeTimeoutMs = options.storeTimeoutMs ?? STORE_CALL_TIMEOUT_MS;
  const dir = path.join(options.artifactsRoot, ...options.segments);
  mkdirSync(dir, { recursive: true });
  const records: ArtifactRecord[] = [];
  const pending: Promise<void>[] = [];
  // A client can remove its temporary directory only after its parent has copied these files.
  const track = (copy: void | Promise<void>): void => {
    if (copy !== undefined) pending.push(copy);
  };

  const sink: ArtifactSink = {
    dir,
    register: (kind, relativePath, registration?: ArtifactRegistration) => {
      const absolute = artifactFile(dir, relativePath);
      // Normalized, with `/`: the report and the store take no other spelling.
      const canonical = path.relative(dir, absolute).split(path.sep).join('/');
      const id = `${options.attemptId}:artifact:${records.length}`;
      const stepId = registration?.stepId ?? (registration?.actor === undefined ? options.currentStepId?.() : undefined);
      const startedAt = registration?.startedAt;
      const record: ArtifactRecord = {
        id,
        kind,
        mediaType: mediaTypeFor(relativePath),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(registration?.actor === undefined ? {} : { actor: registration.actor }),
        redaction: 'incomplete',
        producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
      };
      records.push(record);
      if (kind === 'screenshot') track(options.onScreenshot?.({ path: absolute, relativePath: canonical, ...(stepId === undefined ? {} : { stepId }) }));
      if (registration?.recording === true) track(options.onRecording?.({ path: absolute, relativePath: canonical, ...(stepId === undefined ? {} : { stepId }), ...(startedAt === undefined ? {} : { startedAt }) }));
      if (registration?.missing === true) return id;
      if (kind === 'download') track(options.onDownload?.({ path: absolute, relativePath: canonical, ...(stepId === undefined ? {} : { stepId }) }));
      const reportPath = path.posix.join(...options.segments, canonical);
      const ledger = kind === 'download' ? options.ledger?.() : undefined;
      pending.push(
        (async () => {
          let redaction = registration?.redaction ?? REDACTION_BY_KIND[kind];
          if (registration?.redaction === undefined && ledger !== undefined && isTextLike(record.mediaType) && redactsDownloads(ledger)) {
            redaction = await redactDownload(absolute, ledger);
          }
          // The file is streamed for its size and digest, and a store reads
          // it from its path, so no artifact is held in memory whole. A file
          // that never appeared stays without path, size, or digest, and
          // keeps its incomplete redaction.
          const measured = await measure(absolute);
          if (measured === undefined) return;
          record.path = reportPath;
          record.size = measured.size;
          record.sha256 = measured.sha256;
          record.redaction = redaction;
          const { store } = options;
          if (store === undefined) return;
          let bytes: Uint8Array | undefined;
          const artifact: StoredArtifact = {
            kind,
            mediaType: record.mediaType,
            file: absolute,
            get bytes() {
              return (bytes ??= readFileSync(absolute));
            },
            size: record.size,
            sha256: record.sha256,
            path: reportPath,
            redaction: record.redaction,
            runId: options.identity?.runId ?? '',
            testId: options.identity?.testId ?? '',
            attemptId: options.identity?.attemptId ?? options.attemptId,
            ...(stepId === undefined ? {} : { stepId }),
            ...(startedAt === undefined ? {} : { startedAt }),
          };
          const ref = await storeRef(storeTimeoutMs, (call) => store.put(artifact, call));
          if (ref !== undefined) record.ref = ref;
        })(),
      );
      return id;
    },
    link: (url, link) => {
      const id = `${options.attemptId}:artifact:${records.length}`;
      const stepId = link.stepId ?? (link.actor === undefined ? options.currentStepId?.() : undefined);
      const record: ArtifactRecord = {
        id,
        kind: 'video',
        mediaType: link.mediaType,
        url,
        startedAt: link.startedAt,
        ...(link.actor === undefined ? {} : { actor: link.actor }),
        redaction: REDACTION_BY_KIND.video,
        producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
      };
      records.push(record);
      if (link.recording === true) track(options.onRecordingLink?.({ url, mediaType: link.mediaType, startedAt: link.startedAt, ...(stepId === undefined ? {} : { stepId }) }));
      const { store } = options;
      const putLink = store?.putLink;
      if (putLink !== undefined) {
        pending.push(
          (async () => {
            // Best-effort like `put`: the record keeps its URL either way.
            const ref = await storeRef(storeTimeoutMs, (call) => putLink.call(store, {
              kind: 'video',
              url,
              mediaType: link.mediaType,
              redaction: 'incomplete',
              runId: options.identity?.runId ?? '',
              testId: options.identity?.testId ?? '',
              attemptId: options.identity?.attemptId ?? options.attemptId,
              startedAt: link.startedAt,
              ...(stepId === undefined ? {} : { stepId }),
            }, call));
            if (ref !== undefined) record.ref = ref;
          })(),
        );
      }
      return id;
    },
  };

  const settle = async (): Promise<void> => {
    // Registrations may land while earlier ones are still hashing.
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };

  return { dir, records, sink, settle };
}

/** What a `--last-failed` rerun's attempt directory is called, `rerun-<n>`, numbered from 1. */
const RERUN_DIR = /^rerun-([1-9][0-9]*)$/;

/**
 * Writes `bytes` into an artifact directory at `relative`, a path under it,
 * and returns the path it took: `relative` itself, or the first free `-2`,
 * `-3`, ... before the extension when that is taken. Each name is created
 * exclusively (`wx`), so a file an earlier artifact record names is never
 * replaced, even by a write racing this one across an await.
 */
export async function writeNumberedArtifact(dir: string, relative: string, bytes: Uint8Array): Promise<string> {
  await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
  const extension = path.extname(relative);
  const stem = relative.slice(0, relative.length - extension.length);
  for (let copy = 1; ; copy += 1) {
    const taken = copy === 1 ? relative : `${stem}-${String(copy)}${extension}`;
    try {
      await writeFile(path.join(dir, taken), bytes, { flag: 'wx' });
      return taken;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
  }
}

/** Characters of a label a screenshot's file name keeps, well inside a file system's 255-byte name limit. */
const MAX_LABEL_CHARS = 100;

/**
 * Writes a screenshot an executor or tool attaches into an artifact
 * directory as `<label>.png`, the label cut to file-name characters and to
 * `MAX_LABEL_CHARS`, numbered when the name is taken
 * (`writeNumberedArtifact`). Returns the file's name.
 */
export async function writeScreenshot(dir: string, label: string, bytes: Uint8Array): Promise<string> {
  return writeNumberedArtifact(dir, `${label.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, MAX_LABEL_CHARS)}.png`, bytes);
}

/**
 * Empties an artifact tree down to the files `keep` names, by their report
 * paths, and removes the directories left empty. A `--last-failed` rerun
 * starts this way rather than from an empty tree: the evidence the report it
 * reruns names stays, since that report's results fold into the rerun's and
 * its carried tests are not run again.
 */
export async function pruneArtifacts(root: string, keep: ReadonlySet<string>): Promise<void> {
  const prune = async (dir: string, relative: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw cause;
    }
    let empty = true;
    for (const entry of entries) {
      const reportPath = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (await prune(absolute, reportPath)) await rmdir(absolute);
        else empty = false;
      } else if (keep.has(reportPath)) {
        empty = false;
      } else {
        await rm(absolute, { force: true });
      }
    }
    return empty;
  };
  await prune(root, '');
}

/**
 * The directory a `--last-failed` rerun's attempts write under inside each
 * test's directory, beside the evidence it kept: `rerun-<n>`, past every
 * number any test's directory already holds, so one rerun has one number
 * across the tree and no attempt of it writes into a directory an earlier
 * run's report still names. The number is read, not claimed: two runs on one
 * output at once already share its report and empty each other's results, so
 * a run owns its output alone, and a rerun is no exception.
 */
export async function nextRerunDir(root: string): Promise<string> {
  let taken = 0;
  for (const test of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!test.isDirectory()) continue;
    for (const name of await readdir(path.join(root, test.name))) taken = Math.max(taken, Number(RERUN_DIR.exec(name)?.[1] ?? 0));
  }
  return `rerun-${taken + 1}`;
}

/**
 * An attempt's report segments: its owner's directory (`resultSegment` of the
 * result, or of the serial group its members share), the rerun's directory on
 * a `--last-failed` rerun, and `attempt-<n>`, numbered from 1.
 */
export function attemptSegments(rerunDir: string | undefined, owner: string, attemptIndex: number): readonly string[] {
  return [owner, ...(rerunDir === undefined ? [] : [rerunDir]), `attempt-${attemptIndex + 1}`];
}

/**
 * A download named `relativePath` with every secret `ledger` knows
 * rewritten, when its name says text and its bytes are UTF-8; else `data`
 * as it is, unread. `redaction` is the label the scan earned, as
 * `redactDownload` would give the written file, so the sink need not scan it
 * again; undefined when nothing was scanned, which leaves the label to the
 * sink.
 */
export async function redactDownloadBlob(relativePath: string, data: Blob, ledger: SecretLedger | undefined): Promise<{ readonly data: Blob; readonly redaction?: 'complete' | 'incomplete' }> {
  if (ledger === undefined || !isTextLike(mediaTypeFor(relativePath)) || !redactsDownloads(ledger)) return { data };
  if (!ledger.hasAppSecrets && data.size > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return { data, redaction: 'incomplete' };
  const bytes = await data.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { data, redaction: 'incomplete' };
  }
  const hasAppSecrets = ledger.hasAppSecrets;
  const redacted = ledger.redactFragments(text);
  return { data: redacted === text ? data : new Blob([redacted], { type: data.type }), redaction: hasAppSecrets ? 'complete' : 'incomplete' };
}

/** Cap the extra scan enabled by provider keys alone. */
const MAX_PROVIDER_KEY_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/**
 * Scans UTF-8 downloads for secrets, keeping any leading byte order mark.
 * Only a successful app-secret scan can label a download complete.
 */
async function redactDownload(absolute: string, ledger: SecretLedger): Promise<ArtifactRecord['redaction']> {
  try {
    let bytes: Buffer;
    if (ledger.hasAppSecrets) {
      bytes = await readFile(absolute);
    } else {
      if ((await stat(absolute)).size > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return 'incomplete';
      // Read one extra byte to detect growth after stat without an unbounded read.
      bytes = await buffer(createReadStream(absolute, { end: MAX_PROVIDER_KEY_DOWNLOAD_BYTES }));
      if (bytes.byteLength > MAX_PROVIDER_KEY_DOWNLOAD_BYTES) return 'incomplete';
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const hasAppSecrets = ledger.hasAppSecrets;
    const redacted = ledger.redactFragments(text);
    if (redacted !== text) await writeFileAtomic(absolute, redacted);
    return hasAppSecrets ? 'complete' : 'incomplete';
  } catch {
    return 'incomplete';
  }
}

/** How long the attempt waits for one store call before it records no `ref` and moves on. */
const STORE_CALL_TIMEOUT_MS = 5 * 60_000;

/**
 * The reference one store call returns, or undefined when it failed, ran
 * past `timeoutMs`, or returned no reference. The store's failure is its
 * own: the record keeps its local path, and evidence that did not upload
 * never fails the run. A call past its time is abandoned with its signal
 * aborted.
 */
async function storeRef(timeoutMs: number, call: (options: ArtifactStoreCallOptions) => Promise<{ readonly ref: string }>): Promise<string | undefined> {
  // A held timer, unlike `AbortSignal.timeout`: a store that hangs with nothing else open must not let the process exit before the deadline.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const { ref } = await withAbort(() => call({ signal: deadline.signal }), deadline.signal, () => new Error('artifact store call timed out'));
    return typeof ref === 'string' && ref !== '' ? ref : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Size and SHA-256 of one file, streamed; undefined when it cannot be read. */
async function measure(absolute: string): Promise<{ size: number; sha256: string } | undefined> {
  try {
    const { size } = await stat(absolute);
    const hash = createHash('sha256');
    await pipeline(createReadStream(absolute), hash);
    return { size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  }
}

/** Characters of the test file's name a result's segment keeps. */
const MAX_FILE_SLUG_CHARS = 40;
/** Characters of the title's first words a result's segment keeps. */
const MAX_TITLE_SLUG_CHARS = 32;
/**
 * Hex characters of the result id a result's segment ends in. Results whose
 * file and first title words agree differ only in it, and 32 bits collide
 * within a short search, so it keeps 64.
 */
const RESULT_DIGEST_CHARS = 16;
/** Latin letters NFKD leaves whole, spelled the way a slug reads them. */
const LATIN_LETTERS: Readonly<Record<string, string>> = {
  æ: 'ae', ð: 'd', đ: 'd', ı: 'i', ł: 'l', ø: 'o', œ: 'oe', ß: 'ss', þ: 'th',
};

/**
 * The name a result goes by on disk, its trace page's and its artifact
 * directory's alike: the test file's name, a lowercase ASCII slug of the
 * title's first words, and the head of the result id, e.g.
 * `checkout-applies-the-coupon-1a2b3c4d5e6f7a8b`. A first title word equal to
 * the file's name is left out rather than said twice. The slugs are for
 * reading only; the id keeps two results with the same words (another
 * target, agent, or repeat) apart.
 */
export function resultSegment(result: { readonly id: string; readonly file: string; readonly titlePath: readonly string[] }): string {
  const file = path.posix
    .basename(result.file)
    .replace(/(\.e2e)?\.[cm]?[jt]sx?$/u, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, MAX_FILE_SLUG_CHARS);
  // Accents come off first, so `café` reads `cafe` and `żółć` reads `zolc`, not words split at each accent.
  const words = result.titlePath
    .join(' ')
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .replaceAll(/[æðđıłøœßþ]/g, (letter) => LATIN_LETTERS[letter] ?? letter)
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
  if (words[0] === file) words.shift();
  let title = words[0]?.slice(0, MAX_TITLE_SLUG_CHARS) ?? '';
  for (const word of words.slice(1)) {
    if (title.length + 1 + word.length > MAX_TITLE_SLUG_CHARS) break;
    title = `${title}-${word}`;
  }
  return [file, title, result.id.slice(0, RESULT_DIGEST_CHARS)].filter((part) => part !== '').join('-');
}

/**
 * The media type of a registered artifact, from its extension alone. The
 * comparison ignores case: the page names its own downloads, and a text
 * export a page called `DUMP.TXT` is the text download the ledger must scan.
 * A name that is only an extension, such as `.txt`, still counts as text.
 */
function mediaTypeFor(relativePath: string): string {
  const name = relativePath.toLowerCase();
  for (const [extension, mediaType] of Object.entries(MEDIA_TYPES)) {
    if (name.endsWith(extension)) return mediaType;
  }
  return 'application/octet-stream';
}

/** Every extension the runner recognises, text-like ones included. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.zip': 'application/zip',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
};
