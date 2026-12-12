/** Runtime `TestInfo` and `WorkerInfo` builders, `test.info()` lookup, and annotation sanitization. */

import path from 'node:path';
import type { ResolvedConfig } from '@e2e-dev/core/lib/config/resolve';
import type { ResolvedTarget } from '@e2e-dev/core/lib/config/targets';
import { currentAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { insideCollection } from '../collect/collecting.ts';
import { leftRunning, outlivesTest } from '@e2e-dev/core/lib/expect/poll-scope';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { CollectionError, InfrastructureError, sanitizeRecordedText, TestError, truncateUtf8, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { runningSuiteHook } from '@e2e-dev/core/lib/internal/test-timeout';
import type { AnnotationRecord } from '@e2e-dev/core/lib/run/records';
import type { TestAnnotation, TestConfigInfo, TestInfo, TestInfoError, TestInfoStatus, TestTargetInfo, WorkerInfo } from '../types/test-info.ts';

/** Max UTF-8 bytes kept for an annotation's `type` in reports. */
export const MAX_ANNOTATION_TYPE_BYTES = 256;
/** Max UTF-8 bytes kept for an annotation's `description` in reports. */
export const MAX_ANNOTATION_DESCRIPTION_BYTES = 8192;
/** Max annotations kept per attempt or result in reports. */
export const MAX_ANNOTATIONS = 256;

type TestInfoErrorPhase = NonNullable<TestInfoError['phase']>;

/** Every phase `TestInfoError` names; the record type fails to compile when the union and this list part. */
const TEST_INFO_ERROR_PHASES: Readonly<Record<TestInfoErrorPhase, true>> = {
  beforeEach: true,
  body: true,
  afterEach: true,
  cleanup: true,
};

function isTestInfoErrorPhase(value: string): value is TestInfoErrorPhase {
  return Object.hasOwn(TEST_INFO_ERROR_PHASES, value);
}

interface PublishedTestInfo {
  readonly attemptId: string;
  readonly testInfo: TestInfo;
}

/**
 * `test.info()` takes no fixture, so the running attempt's `TestInfo` sits
 * beside the attempt core publishes (`publishAttempt`), on a slot of its own:
 * `TestInfo` is the runner's type, which core does not know.
 */
const testInfoSlot = realmSlot<PublishedTestInfo>('e2e.testInfo.v1');

/** Names `testInfo` as attempt `attemptId`'s until `until` fires; a stale clear never removes a newer one. */
export function publishTestInfo(attemptId: string, testInfo: TestInfo, until: AbortSignal): void {
  if (until.aborted) return;
  const published: PublishedTestInfo = { attemptId, testInfo };
  testInfoSlot.set(globalThis, published);
  until.addEventListener(
    'abort',
    () => {
      if (testInfoSlot.get(globalThis) === published) testInfoSlot.delete(globalThis);
    },
    { once: true },
  );
}

/**
 * Returns `TestInfo` for the currently running test attempt. Refuses calls
 * outside a running test, from work a test left running (a body past its
 * timeout), in a suite hook (`beforeAll`/`afterAll`), or in a worker-scoped
 * fixture, and during collection: at a test file's top level or in a
 * describe body.
 */
export function currentTestInfo(): TestInfo {
  // An attempt published while a file collects is another test's.
  if (insideCollection()) {
    throw new CollectionError(
      'test.info() was called while a test file was being collected; call it inside a running test, beforeEach, afterEach, or test-scoped fixture',
    );
  }
  // The published attempt may already be the next test's.
  if (leftRunning()) {
    const error = new TestError('CANCELLED', 'test.info() was called after its test ended');
    markAbandonedRejection(error);
    throw error;
  }
  if (outlivesTest()) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'test.info() is not available inside a worker-scoped fixture: a worker fixture outlives any single test; use its third parameter (workerInfo) instead',
    );
  }
  if (runningSuiteHook() !== undefined) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'test.info() is not available inside a beforeAll or afterAll hook; use its second parameter (workerInfo) instead',
    );
  }
  const attempt = currentAttempt();
  if (attempt === undefined) {
    throw new CollectionError(
      'test.info() can only be called inside a running test, beforeEach, afterEach, or test-scoped fixture',
    );
  }
  const published = testInfoSlot.get(globalThis);
  if (published?.attemptId !== attempt.attemptId) {
    throw new InfrastructureError('WORKER_PROTOCOL', `attempt ${attempt.attemptId} is running without its TestInfo`);
  }
  return published.testInfo;
}

/** Builds a frozen read-only summary of one resolved target. */
function buildTargetInfo(target: ResolvedTarget): TestTargetInfo {
  return Object.freeze({
    name: target.name,
    platform: target.platform,
    url: target.app.base?.href,
    environment: target.app.environment,
    fullyParallel: target.fullyParallel,
  });
}

/** Builds a frozen read-only summary of the resolved run config, without secrets or live handles. */
function buildConfigInfo(config: ResolvedConfig, headed: boolean): TestConfigInfo {
  return Object.freeze({
    projectId: config.projectId,
    projectRoot: config.projectRoot,
    outputDir: config.output,
    timeout: config.timeout,
    launchTimeout: config.launchTimeout,
    actionTimeout: config.actionTimeout,
    assertionTimeout: config.assertionTimeout,
    cleanupTimeout: config.cleanupTimeout,
    retries: config.retries,
    workers: config.workers,
    headed,
    targets: Object.freeze(config.targets.map(buildTargetInfo)),
  });
}

/** Builds a frozen `WorkerInfo` for one worker and target. */
export function buildWorkerInfo(options: {
  readonly workerIndex: number;
  readonly parallelIndex: number;
  readonly target: ResolvedTarget;
  readonly config: ResolvedConfig;
  readonly headed: boolean;
}): WorkerInfo {
  return Object.freeze({
    workerIndex: options.workerIndex,
    parallelIndex: options.parallelIndex,
    target: buildTargetInfo(options.target),
    config: buildConfigInfo(options.config, options.headed),
  });
}

/**
 * Resolves `pathSegments` inside `outputDir`, refusing non-string segments
 * and any path that escapes `outputDir`, as written or through a symlink
 * that already exists under it.
 */
export function resolveOutputPath(outputDir: string, pathSegments: readonly string[]): string {
  for (const segment of pathSegments) {
    if (typeof segment !== 'string') {
      throw new TestError('INVALID_ARGUMENT', `testInfo.outputPath() path segments must be strings, got ${typeof segment}`);
    }
  }
  const base = path.resolve(outputDir);
  const resolved = path.resolve(base, ...pathSegments);
  if (resolved === base) return resolved;
  if (!isInside(base, resolved) || !isInside(realpathOfExisting(base), realpathOfExisting(resolved))) {
    throw new TestError('INVALID_ARGUMENT', 'testInfo.outputPath() must stay inside testInfo.outputDir');
  }
  return resolved;
}

/** Whether `target` is `base` or below it. */
function isInside(base: string, target: string): boolean {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Normalizes, redacts, sanitizes, and bounds annotations before they enter a
 * record or report. Invalid entries pushed at runtime are ignored rather than
 * breaking report schema validation, and an empty description is dropped. An
 * entry whose `type` or `description` throws when read is dropped too; a
 * `redact` that throws still throws, so nothing unredacted is kept.
 */
export function sanitizeAnnotations(
  annotations: readonly unknown[],
  redact: (text: string) => string,
): AnnotationRecord[] {
  const result: AnnotationRecord[] = [];
  for (const entry of annotations) {
    if (result.length >= MAX_ANNOTATIONS) break;
    const raw = readAnnotation(entry);
    if (raw === undefined) continue;
    const type = boundAnnotationText(raw.type, redact, MAX_ANNOTATION_TYPE_BYTES);
    if (type.trim() === '') continue;
    const description = raw.description === undefined ? '' : boundAnnotationText(raw.description, redact, MAX_ANNOTATION_DESCRIPTION_BYTES);
    // An empty description is no description, so reports test one thing.
    result.push(description === '' ? { type } : { type, description });
  }
  return result;
}

/** The string fields of one annotation, read once; `undefined` for an entry that is not one or throws when read. */
function readAnnotation(entry: unknown): { readonly type: string; readonly description: string | undefined } | undefined {
  try {
    if (!isPlainObject(entry)) return undefined;
    const type = entry['type'];
    if (typeof type !== 'string' || type.trim() === '') return undefined;
    const description = entry['description'];
    return { type, description: typeof description === 'string' ? description : undefined };
  } catch {
    return undefined;
  }
}

/**
 * Redacted before and after control characters are stripped, since stripping
 * an escape sequence can join the two halves of a secret, and before it is
 * cut to `maxBytes`, so the cut never leaves part of a secret unmatched.
 */
function boundAnnotationText(text: string, redact: (text: string) => string, maxBytes: number): string {
  return truncateUtf8(redact(sanitizeRecordedText(redact(text))), maxBytes);
}

/** Narrows a redacted `SerializedError` to the public `TestInfoError` shape. */
export function toTestInfoError(error: SerializedError): TestInfoError {
  const phase = error.phase !== undefined && isTestInfoErrorPhase(error.phase) ? error.phase : undefined;
  return Object.freeze({
    code: error.code,
    message: error.message,
    ...(error.stack === undefined ? {} : { stack: error.stack }),
    ...(phase === undefined ? {} : { phase }),
  });
}

export interface CreateTestInfoOptions {
  readonly workerInfo: WorkerInfo;
  readonly testId: string;
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly tags: readonly string[];
  readonly agent: string;
  readonly retry: number;
  readonly repeatEachIndex: number;
  readonly outputDir: string;
  readonly annotations: TestAnnotation[];
  readonly getTimeout: () => number;
  readonly getDuration: () => number;
  readonly getExpectedStatus: () => 'passed' | 'failed';
  readonly getStatus: () => TestInfoStatus | undefined;
  readonly getError: () => TestInfoError | undefined;
  readonly getErrors: () => readonly TestInfoError[];
}

/** Creates the live `TestInfo` object for one running test attempt. */
export function createTestInfo(options: CreateTestInfoOptions): TestInfo {
  const titlePath = Object.freeze([...options.titlePath]);
  const tags = Object.freeze([...options.tags]);
  const outputDir = options.outputDir;
  return {
    workerIndex: options.workerInfo.workerIndex,
    parallelIndex: options.workerInfo.parallelIndex,
    target: options.workerInfo.target,
    config: options.workerInfo.config,
    testId: options.testId,
    title: options.title,
    titlePath,
    file: options.file,
    line: options.line,
    column: options.column,
    tags,
    agent: options.agent,
    retry: options.retry,
    repeatEachIndex: options.repeatEachIndex,
    outputDir,
    annotations: options.annotations,
    get timeout(): number {
      return options.getTimeout();
    },
    get duration(): number {
      return options.getDuration();
    },
    get expectedStatus(): 'passed' | 'failed' {
      return options.getExpectedStatus();
    },
    get status(): TestInfoStatus | undefined {
      return options.getStatus();
    },
    get error(): TestInfoError | undefined {
      return options.getError();
    },
    get errors(): readonly TestInfoError[] {
      return Object.freeze([...options.getErrors()]);
    },
    outputPath(...pathSegments: string[]): string {
      return resolveOutputPath(outputDir, pathSegments);
    },
  };
}
