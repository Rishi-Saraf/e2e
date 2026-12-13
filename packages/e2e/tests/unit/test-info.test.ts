/** Unit tests for `test.info()`, `resolveOutputPath`, `sanitizeAnnotations`, annotation registration, and reporter rendering. */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResolvedSecret } from '@e2e-dev/core/lib/config/resolve';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { publishAttempt } from '@e2e-dev/core/lib/expect/attempt';
import { pollLineage } from '@e2e-dev/core/lib/expect/poll-scope';
import { SoftFailures } from '@e2e-dev/core/lib/expect/soft';
import {
  currentTestInfo,
  MAX_ANNOTATIONS,
  MAX_ANNOTATION_DESCRIPTION_BYTES,
  MAX_ANNOTATION_TYPE_BYTES,
  publishTestInfo,
  resolveOutputPath,
  sanitizeAnnotations,
} from '../../src/run/test-info.ts';
import { inSuiteHook } from '@e2e-dev/core/lib/internal/test-timeout';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { collectModule, collectRedaction, describe as suite, test } from '../../src/collect/registry.ts';
import { renderJunitReport } from '../../src/report/junit.ts';
import { renderCtrfReport } from '../../src/report/ctrf.ts';
import { renderMarkdownReport } from '../../src/report/markdown.ts';
import { renderTracePage } from '../../src/report/failure-text.ts';
import { foldLastRun } from '../../src/report/fold.ts';
import { ListReporter } from '../../src/report/list.ts';
import { outcome } from '../../src/report/outcome.ts';
import type { Report1Document, ReportResult } from '../../src/report/build.ts';
import type { AnnotationRecord } from '@e2e-dev/core/lib/run/records';
import type { TestInfo } from '../../src/types/test-info.ts';
import { toyTestInfo } from '../helpers/suite-hooks.ts';

describe('resolveOutputPath', () => {
  const base = path.resolve('/tmp/e2e-artifacts/test-1/attempt-1');

  it('returns outputDir itself when given no segments', () => {
    expect(resolveOutputPath(base, [])).toBe(base);
  });

  it('joins nested path segments inside outputDir', () => {
    expect(resolveOutputPath(base, ['logs', 'server.txt'])).toBe(path.join(base, 'logs', 'server.txt'));
  });

  it('allows filenames that start with two dots inside outputDir', () => {
    expect(resolveOutputPath(base, ['..hidden.txt'])).toBe(path.join(base, '..hidden.txt'));
  });

  it('rejects parent directory traversal and absolute paths', () => {
    for (const segments of [['..'], ['..', 'secret.txt'], ['sub', '..', '..', 'escape'], ['/etc/passwd']]) {
      expect(() => resolveOutputPath(base, segments)).toThrow(
        expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('stay inside') }),
      );
    }
  });

  it('rejects non-string path segments', () => {
    expect(() => resolveOutputPath(base, [123 as unknown as string])).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
  });

  it('rejects a path through a symlink under outputDir that leads outside it, and keeps paths that do not exist yet', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'e2e-output-path-'));
    try {
      const outputDir = path.join(root, 'out');
      const outside = path.join(root, 'outside');
      mkdirSync(path.join(outputDir, 'real'), { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, path.join(outputDir, 'link'));
      symlinkSync(path.join(root, 'not-there'), path.join(outputDir, 'dangling'));
      symlinkSync(path.join(outputDir, 'real'), path.join(outputDir, 'inner'));
      for (const segments of [['link', 'file.txt'], ['link'], ['dangling', 'file.txt']]) {
        expect(() => resolveOutputPath(outputDir, segments), segments.join('/')).toThrow(
          expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('stay inside') }),
        );
      }
      expect(resolveOutputPath(outputDir, ['inner', 'a.txt'])).toBe(path.join(outputDir, 'inner', 'a.txt'));
      expect(resolveOutputPath(outputDir, ['logs', 'new', 'a.txt'])).toBe(path.join(outputDir, 'logs', 'new', 'a.txt'));
      expect(resolveOutputPath(outputDir, ['.'])).toBe(outputDir);
      const notYet = path.join(root, 'not-yet');
      expect(resolveOutputPath(notYet, [])).toBe(notYet);
      expect(resolveOutputPath(notYet, ['.'])).toBe(notYet);
      expect(resolveOutputPath(notYet, ['a', 'b.txt'])).toBe(path.join(notYet, 'a', 'b.txt'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sanitizeAnnotations', () => {
  it('redacts secrets, strips control characters, truncates long values, and drops invalid entries', () => {
    const redact = (text: string): string => text.replaceAll('SUPER_SECRET', '[REDACTED:token]');
    const sanitized = sanitizeAnnotations(
      [
        { type: 'issue', description: 'token SUPER_SECRET\u001b[31m leaked' },
        { type: 'owner' },
        { type: '  ' },
        null,
        'not-an-object',
        { type: 'long-' + 'a'.repeat(400), description: 'b'.repeat(9000) },
        { type: 'non-string-desc', description: 42 },
        { type: 'empty-desc', description: '' },
      ],
      redact,
    );
    expect(sanitized).toHaveLength(5);
    expect(sanitized[0]).toEqual({ type: 'issue', description: 'token [REDACTED:token] leaked' });
    expect(sanitized[1]).toEqual({ type: 'owner' });
    expect(Buffer.byteLength(sanitized[2]!.type, 'utf8')).toBeLessThanOrEqual(MAX_ANNOTATION_TYPE_BYTES);
    expect(Buffer.byteLength(sanitized[2]!.description!, 'utf8')).toBeLessThanOrEqual(MAX_ANNOTATION_DESCRIPTION_BYTES);
    expect(sanitized[3]).toEqual({ type: 'non-string-desc' });
    expect(sanitized[4]).toEqual({ type: 'empty-desc' });
  });

  it('redacts a secret an escape sequence splits, in type and description, before the cut', () => {
    const redact = (text: string): string => text.replaceAll('ORANGE_VAL', '[REDACTED:fruit]');
    const [split, cut] = sanitizeAnnotations(
      [
        { type: 'ORANGE\u001b[32m_VAL', description: 'key ORANGE\u001b[0m_VAL end' },
        // Joined, the secret straddles the description's byte limit.
        { type: 'cut', description: `${'x'.repeat(MAX_ANNOTATION_DESCRIPTION_BYTES - 5)}ORANGE\u001b[0m_VAL` },
      ],
      redact,
    );
    expect(split).toEqual({ type: '[REDACTED:fruit]', description: 'key [REDACTED:fruit] end' });
    expect(cut!.description).not.toContain('ORANG');
    expect(Buffer.byteLength(cut!.description!, 'utf8')).toBeLessThanOrEqual(MAX_ANNOTATION_DESCRIPTION_BYTES);
  });

  it('redacts the whole of an escape-split value that a shorter one starts, and a value holding an escape', () => {
    const key = 'sk-proj-ABCDEFGHIJKLMNOPQRST';
    const ledger = new SecretLedger(
      [['PREFIX', 'sk-proj-'], ['SHORT', 'orange-juice'], ['LONG', 'orange-juice-and-more-pulp'], ['COLORED', 'token-value\u001b[32m-colored-tail']],
      { revision: 0, values: () => [], providerKeys: () => [['OPENAI_API_KEY', key]] },
    );
    const sanitized = sanitizeAnnotations(
      [
        { type: 'key', description: 'sk-proj-ABCDEFG\u001b[32mHIJKLMNOPQRST' },
        { type: 'orange-juice-and\u001b[1m-more-pulp', description: 'x orange-juice-and\u001b[1m-more-pulp y' },
        { type: 'colored', description: 'token-value\u001b[32m-colored-tail' },
      ],
      ledger.redact,
    );
    expect(sanitized).toEqual([
      { type: 'key', description: '<secret:OPENAI_API_KEY>' },
      { type: '<secret:LONG>', description: 'x <secret:LONG> y' },
      { type: 'colored', description: '<secret:COLORED>' },
    ]);
  });

  it('drops an entry whose fields throw when read and keeps its siblings', () => {
    const sanitized = sanitizeAnnotations(
      [
        { type: 'before' },
        {
          get type(): string {
            throw new Error('type getter');
          },
        },
        {
          type: 'info',
          get description(): string {
            return currentTestInfo().title;
          },
        },
        new Proxy({}, { getPrototypeOf: () => { throw new Error('proxy'); } }),
        { type: 'after', description: 'kept' },
      ],
      (text) => text,
    );
    expect(sanitized).toEqual([{ type: 'before' }, { type: 'after', description: 'kept' }]);
  });

  it('throws when redaction throws, keeping nothing unredacted', () => {
    expect(() =>
      sanitizeAnnotations([{ type: 'issue' }], () => {
        throw new Error('ledger failed');
      }),
    ).toThrow('ledger failed');
  });

  it('caps the number of annotations at MAX_ANNOTATIONS', () => {
    const many = Array.from({ length: MAX_ANNOTATIONS + 20 }, (_, i) => ({ type: `a-${i}` }));
    expect(sanitizeAnnotations(many, (t) => t)).toHaveLength(MAX_ANNOTATIONS);
  });
});

describe('currentTestInfo', () => {
  const makeBudget = (): AttemptBudget => new AttemptBudget(new AbortController().signal, new Deadline(10_000));
  /** Publishes attempt `attemptId` until `until` fires, with `info` as its `TestInfo` when given. */
  const publishToyAttempt = (attemptId: string, until: AbortSignal, info?: TestInfo): void => {
    publishAttempt(
      {
        attemptId,
        testKind: 'test',
        assertionTimeout: 5000,
        toPass: { timeout: 0, intervals: [100] },
        recordSecondaryError: () => undefined,
        budget: makeBudget(),
        soft: new SoftFailures(),
      },
      until,
    );
    if (info !== undefined) publishTestInfo(attemptId, info, until);
  };

  it('throws COLLECTION_ERROR outside any running test', () => {
    expect(() => currentTestInfo()).toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));
  });

  it('returns the published testInfo inside a running test attempt', () => {
    const end = new AbortController();
    const info = toyTestInfo();
    publishToyAttempt('att-1', end.signal, info);
    try {
      expect(currentTestInfo()).toBe(info);
    } finally {
      end.abort();
    }
  });

  it("never returns an ended attempt's testInfo to the next attempt", () => {
    const first = new AbortController();
    publishToyAttempt('att-first', first.signal, toyTestInfo());
    first.abort();
    const second = new AbortController();
    publishToyAttempt('att-second', second.signal);
    try {
      expect(() => currentTestInfo()).toThrow(
        expect.objectContaining({ code: 'WORKER_PROTOCOL', message: expect.stringContaining('att-second') }),
      );
    } finally {
      second.abort();
    }
  });

  it('refuses calls inside a beforeAll or afterAll hook', async () => {
    await inSuiteHook(
      {
        name: 'a beforeAll hook',
        budget: makeBudget(),
        assertionTimeout: 5000,
        toPass: { timeout: 0, intervals: [100] },
        recordSecondaryError: () => undefined,
      },
      async () => {
        expect(() => currentTestInfo()).toThrow(
          expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('workerInfo') }),
        );
      },
    );
  });

  it('refuses calls inside a worker-scoped fixture even while a test attempt is published', async () => {
    const end = new AbortController();
    publishToyAttempt('att-worker', end.signal, toyTestInfo());
    try {
      const lineage = pollLineage({ outlivesTest: true });
      await lineage.run(async () => {
        expect(() => currentTestInfo()).toThrow(
          expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('worker-scoped fixture') }),
        );
      });
    } finally {
      end.abort();
    }
  });
});

describe('annotation collection and validation', () => {
  it('collects annotations from enclosing describes outermost first, then the test, and redacts static secrets', async () => {
    const reg = await collectModule(
      async () => {
        suite('outer', { annotation: { type: 'area', description: 'auth SECRET_VAL' } }, () => {
          suite('inner', { annotation: [{ type: 'team', description: 'core' }] }, () => {
            test(
              'signs in',
              { annotation: [{ type: 'issue', description: 'https://example.com/1' }, { type: 'smoke' }] },
              async () => {},
            );
          });
        });
      },
      undefined,
      { title: (text) => text, annotation: (text) => text.replaceAll('SECRET_VAL', '[REDACTED]') },
    );
    expect(reg.tests[0]!.annotations).toEqual([
      { type: 'area', description: 'auth [REDACTED]' },
      { type: 'team', description: 'core' },
      { type: 'issue', description: 'https://example.com/1' },
      { type: 'smoke' },
    ]);
  });

  it('redacts a secret an escape sequence splits in a declared annotation, on a test that never runs too', async () => {
    const secrets = new Map<string, ResolvedSecret>([['FRUIT', { name: 'FRUIT', purpose: 'generic-secret', value: 'ORANGE_VAL' }]]);
    const reg = await collectModule(
      async () => {
        test('skipped', { skip: true, annotation: { type: 'ORANGE\u001b[32m_VAL', description: 'key ORANGE\u001b[0m_VAL' } }, async () => {});
        test('runs', { annotation: { type: 'note', description: `${'x'.repeat(MAX_ANNOTATION_DESCRIPTION_BYTES - 5)}ORANGE\u001b[0m_VAL` } }, async () => {});
      },
      undefined,
      collectRedaction(secrets),
    );
    const [skipped, runs] = reg.tests;
    expect(skipped!.annotations).toEqual([{ type: '<secret:FRUIT>', description: 'key <secret:FRUIT>' }]);
    expect(runs!.annotations[0]!.description).not.toContain('ORANG');
  });

  it('redacts a provider key whose start is a configured secret, whole', async () => {
    const key = 'sk-e2e-overlap-PREFIX-private-suffix-0123456789';
    registerProviderKey('test-info.overlap', key);
    const secrets = new Map<string, ResolvedSecret>([['PREFIX', { name: 'PREFIX', purpose: 'generic-secret', value: 'sk-e2e-overlap-PREFIX' }]]);
    const reg = await collectModule(
      async () => {
        test('skipped', { skip: true, annotation: { type: 'key', description: `uses ${key}` } }, async () => {});
        suite('group', { annotation: { type: key } }, () => {
          test('runs', async () => {});
        });
      },
      undefined,
      collectRedaction(secrets),
    );
    const text = JSON.stringify(reg.tests.map((registered) => registered.annotations));
    expect(text).not.toContain('private-suffix');
    expect(text).not.toContain('0123456789');
    expect(text).not.toContain('sk-e2e-overlap');
    expect(reg.tests[0]!.annotations[0]!.description).toMatch(/^uses <secret:[^>]+>$/);
  });

  it('redacts a provider key an escape splits whole when a configured secret is its start', async () => {
    const key = 'sk-e2e-ansi-PREFIX-private-suffix-0123456789';
    const split = `${key.slice(0, 26)}\u001b[32m${key.slice(26)}`;
    registerProviderKey('test-info.ansi-overlap', key);
    const secrets = new Map<string, ResolvedSecret>([['PREFIX', { name: 'PREFIX', purpose: 'generic-secret', value: 'sk-e2e-ansi-PREFIX' }]]);
    const reg = await collectModule(
      async () => {
        test('skipped', { skip: true, annotation: { type: 'key', description: `uses ${split}` } }, async () => {});
        suite('group', { annotation: { type: split } }, () => {
          test('runs', async () => {});
        });
      },
      undefined,
      collectRedaction(secrets),
    );
    const text = JSON.stringify(reg.tests.map((registered) => registered.annotations));
    expect(text).not.toContain('suffix');
    expect(text).not.toContain('0123456789');
    expect(reg.tests[0]!.annotations).toEqual([{ type: 'key', description: 'uses <secret:test-info.ansi-overlap>' }]);
    expect(reg.tests[1]!.annotations).toEqual([{ type: '<secret:test-info.ansi-overlap>' }]);
  });

  it('refuses test.info() during collection while another attempt is published, leaving it untouched', async () => {
    const end = new AbortController();
    const info = toyTestInfo();
    const annotationsBefore = [...info.annotations];
    publishAttempt(
      {
        attemptId: 'att-live',
        testKind: 'test',
        assertionTimeout: 5000,
        toPass: { timeout: 0, intervals: [100] },
        recordSecondaryError: () => undefined,
        budget: new AttemptBudget(new AbortController().signal, new Deadline(10_000)),
        soft: new SoftFailures(),
      },
      end.signal,
    );
    publishTestInfo('att-live', info, end.signal);
    try {
      await expect(
        collectModule(async () => {
          test.info().annotations.push({ type: 'leaked' });
          test('never registers', async () => {});
        }),
      ).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR', message: expect.stringContaining('being collected') }));
      await expect(
        collectModule(async () => {
          suite('group', () => {
            test.info();
          });
        }),
      ).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));
      // Work a file's top level awaits is collection too; the attempt running beside it is not.
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const collecting = collectModule(async () => {
        await paused;
        test.info();
      });
      expect(currentTestInfo()).toBe(info);
      resume();
      await expect(collecting).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));
      expect(info.annotations).toEqual(annotationsBefore);
    } finally {
      end.abort();
    }
  });

  it('rejects invalid annotation shapes at collection', async () => {
    await expect(
      collectModule(async () => {
        test('bad type', { annotation: { type: '   ' } }, async () => {});
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));

    await expect(
      collectModule(async () => {
        test('unknown key', { annotation: { type: 'ok', extra: 1 } as never }, async () => {});
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));

    await expect(
      collectModule(async () => {
        test('bad description', { annotation: { type: 'ok', description: 123 as never } }, async () => {});
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'COLLECTION_ERROR' }));
  });
});

describe('reporter rendering of annotations', () => {
  function sampleReport(): Report1Document {
    const result: ReportResult = {
      id: 'a'.repeat(64),
      testId: 'tests/a.e2e.ts::annotated',
      kind: 'test',
      declarationIndex: 0,
      titlePath: ['annotated'],
      file: 'tests/a.e2e.ts',
      source: { file: 'tests/a.e2e.ts', line: 3, column: 1 },
      targetId: 'web',
      platform: 'web',
      agent: 'default',
      repeat: 0,
      tags: ['smoke'],
      annotations: [
        { type: 'issue', description: 'https://example.com/issues/42?a=1&b=2' },
        { type: 'owner' },
      ],
      selected: true,
      status: 'passed',
      attempts: [
        {
          id: '018f0f5c-7b2a-7abc-8abc-1123456789ab',
          index: 0,
          status: 'passed',
          startedAt: '2026-11-24T12:00:00.000Z',
          durationMs: 250,
          steps: [],
          artifacts: [],
          secondaryErrors: [],
          cleanup: 'complete',
          annotations: [
            { type: 'issue', description: 'https://example.com/issues/42?a=1&b=2' },
            { type: 'owner' },
          ],
        },
      ],
    };
    return {
      schemaVersion: 'report-1',
      run: {
        id: '018f0f5c-7b2a-7abc-8abc-000000000000',
        specVersion: '0.1',
        runner: { name: 'e2e', version: '0.25.0' },
        status: 'passed',
        exitCode: 0,
        startedAt: '2026-11-24T12:00:00.000Z',
        finishedAt: '2026-11-24T12:00:01.000Z',
        durationMs: 1000,
        project: { id: 'demo', configDigest: '0'.repeat(64) },
        environment: { trustNoticeShown: false, os: 'darwin 24.0', arch: 'arm64', runtime: 'node v24.0.0' },
        targets: [],
        serialGroups: [],
        results: [result],
        errors: [],
        summary: { discovered: 1, selected: 1, executed: 1, passed: 1, failed: 0, interrupted: 0, flaky: 0, skipped: 0 },
        limits: { maxAgentContextBytes: 16384, maxLedgerBytes: 16384, maxObservationBytes: 262144, maxEventsPerStep: 200, maxModelTokensPerCall: 64000 },
        usage: { discoveredResults: 1, maxAgentContextBytes: 0, maxLedgerBytes: 0, maxObservationBytes: 0, artifactBytes: 0, downloads: 0, events: 0, modelTokens: 0, maxModelCallsInStep: 0, maxActionStepsInStep: 0 },
      },
    };
  }

  it('emits JUnit <properties> with XML-escaped annotation values', () => {
    const xml = renderJunitReport(sampleReport());
    expect(xml).toContain('<properties>');
    expect(xml).toContain('<property name="issue" value="https://example.com/issues/42?a=1&amp;b=2"/>');
    expect(xml).toContain('<property name="owner" value=""/>');
  });

  it('includes annotations in CTRF extra annotations', () => {
    const parsed = JSON.parse(renderCtrfReport(sampleReport())) as {
      results: { tests: { extra?: { 'e2e-inc.e2e'?: { annotations?: unknown[] } } }[] };
    };
    expect(parsed.results.tests[0]!.extra?.['e2e-inc.e2e']?.annotations).toEqual([
      { type: 'issue', description: 'https://example.com/issues/42?a=1&b=2' },
      { type: 'owner' },
    ]);
  });

  it('renders annotations in markdown summary and trace.md', () => {
    const report = sampleReport();
    const md = renderMarkdownReport(report);
    expect(md).toContain('issue: `https://example.com/issues/42?a=1&b=2`; owner');
    const result = report.run.results[0]!;
    const trace = renderTracePage(report, result, outcome(result, new Map()));
    expect(trace).toContain('Annotations: `issue`: `https://example.com/issues/42?a=1&b=2` · `owner`');
  });

  it('prints annotation glance lines in the list reporter', () => {
    const chunks: string[] = [];
    const reporter = new ListReporter(
      { write: (line) => chunks.push(line) },
      { live: false, colors: false },
    );
    reporter.handle({
      type: 'test-finished',
      result: {
        test: {
          kind: 'test',
          title: 'annotated test',
          titlePath: ['annotated test'],
          declarationIndex: 0,
          sessions: [],
          tags: [],
          annotations: [{ type: 'issue', description: 'https://example.com/1' }],
          source: { file: 'tests/a.e2e.ts', line: 1, column: 1 },
          file: 'tests/a.e2e.ts',
          id: 'tests/a.e2e.ts::annotated%20test',
          serialId: undefined,
        },
        target: { name: 'web', platform: 'web' },
        agent: 'default',
        repeat: 0,
        status: 'passed',
        selected: true,
        attempts: [
          {
            id: '018f0f5c-7b2a-7abc-8abc-1123456789ab',
            index: 0,
            status: 'passed',
            startedAt: '2026-11-24T12:00:00.000Z',
            durationMs: 120,
            steps: [],
            artifacts: [],
            secondaryErrors: [],
            cleanup: 'complete',
            annotations: [
              { type: 'issue', description: 'https://example.com/1' },
              { type: 'smoke' },
              { type: 'diagnostic', description: 'first line\n  second line' },
            ],
          },
        ],
      },
    });
    const output = chunks.join('');
    expect(output).toContain('issue: https://example.com/1');
    expect(chunks.some((line) => line.trimEnd().endsWith(' smoke'))).toBe(true);
    expect(chunks.some((line) => line.trimEnd().endsWith('diagnostic: first line second line'))).toBe(true);
    expect(output).not.toContain('\n  second line');
  });

  it('prints the runtime annotations of a serial member that skipped itself', () => {
    const chunks: string[] = [];
    const reporter = new ListReporter({ write: (line) => chunks.push(line) }, { live: false, colors: false });
    const declared = [{ type: 'flow', description: 'wizard' }];
    reporter.handle({
      type: 'serial-group',
      group: {
        id: 'g1',
        serialId: 'wizard',
        declarationIndex: 0,
        file: 'tests/a.e2e.ts',
        titlePath: ['wizard'],
        targetId: 'web',
        platform: 'web',
        agent: 'default',
        repeat: 0,
        memberTestIds: ['m1'],
        status: 'passed',
        attempts: [
          {
            id: 'group-attempt-0',
            cutRetry: false,
            index: 0,
            status: 'passed',
            startedAt: '2026-11-24T12:00:00.000Z',
            durationMs: 10,
            members: [
              {
                id: 'member-m1',
                index: 0,
                testId: 'm1',
                status: 'skipped',
                skip: { cause: 'explicit', reason: 'not today' },
                startedAt: '2026-11-24T12:00:00.000Z',
                durationMs: 10,
                steps: [],
                secondaryErrors: [],
                annotations: [...declared, { type: 'pushed', description: 'before-skip' }],
              },
            ],
            artifacts: [],
            secondaryErrors: [],
            cleanup: 'complete',
          },
        ],
      },
    });
    reporter.handle({
      type: 'test-finished',
      result: {
        test: {
          kind: 'test',
          title: 'step',
          titlePath: ['wizard', 'step'],
          declarationIndex: 0,
          sessions: [],
          tags: [],
          annotations: declared,
          source: { file: 'tests/a.e2e.ts', line: 1, column: 1 },
          file: 'tests/a.e2e.ts',
          id: 'm1',
          serialId: 'wizard',
        },
        target: { name: 'web', platform: 'web' },
        agent: 'default',
        repeat: 0,
        status: 'skipped',
        skip: { cause: 'explicit', reason: 'not today' },
        selected: true,
        serialGroupId: 'g1',
        attempts: [],
      },
    });
    expect(chunks.join('')).toContain('pushed: before-skip');
  });

  it('prints the runtime annotations of a serial member when a later retry never reached the members', () => {
    const chunks: string[] = [];
    const reporter = new ListReporter({ write: (line) => chunks.push(line) }, { live: false, colors: false });
    const declared = [{ type: 'flow', description: 'wizard' }];
    const groupAttempt = (index: number, cutRetry: boolean, annotations: AnnotationRecord[]) => ({
      id: `group-attempt-${index}`,
      cutRetry,
      index,
      status: 'failed' as const,
      startedAt: '2026-11-24T12:00:00.000Z',
      durationMs: 10,
      members: [
        {
          id: `member-m1-${index}`,
          index: 0,
          testId: 'm1',
          status: 'failed' as const,
          startedAt: '2026-11-24T12:00:00.000Z',
          durationMs: 10,
          steps: [],
          secondaryErrors: [],
          annotations,
        },
      ],
      artifacts: [],
      secondaryErrors: [],
      cleanup: 'complete' as const,
    });
    reporter.handle({
      type: 'serial-group',
      group: {
        id: 'g1',
        serialId: 'wizard',
        declarationIndex: 0,
        file: 'tests/a.e2e.ts',
        titlePath: ['wizard'],
        targetId: 'web',
        platform: 'web',
        agent: 'default',
        repeat: 0,
        memberTestIds: ['m1'],
        status: 'failed',
        attempts: [groupAttempt(0, false, [...declared, { type: 'pushed', description: 'first-try' }]), groupAttempt(1, true, declared)],
      },
    });
    reporter.handle({
      type: 'test-finished',
      result: {
        test: {
          kind: 'test',
          title: 'step',
          titlePath: ['wizard', 'step'],
          declarationIndex: 0,
          sessions: [],
          tags: [],
          annotations: declared,
          source: { file: 'tests/a.e2e.ts', line: 1, column: 1 },
          file: 'tests/a.e2e.ts',
          id: 'm1',
          serialId: 'wizard',
        },
        target: { name: 'web', platform: 'web' },
        agent: 'default',
        repeat: 0,
        status: 'failed',
        selected: true,
        serialGroupId: 'g1',
        attempts: [],
      },
    });
    expect(chunks.join('')).toContain('pushed: first-try');
  });

  it('keeps the annotations of the run that reached a test the --last-failed rerun never reached', () => {
    const previous = sampleReport();
    const declared = { type: 'issue', description: 'https://example.com/issues/42?a=1&b=2' };
    const pushed = { type: 'pushed', description: 'first-run' };
    const failed: ReportResult = {
      ...previous.run.results[0]!,
      status: 'failed',
      annotations: [declared, pushed],
      attempts: [{ ...previous.run.results[0]!.attempts[0]!, status: 'failed', annotations: [declared, pushed] }],
    };
    // Interrupted before its attempt recorded anything: only the declared annotations.
    const unreached: ReportResult = { ...failed, status: 'interrupted', annotations: [declared], attempts: [] };
    const folded = foldLastRun(
      { ...previous, run: { ...previous.run, results: [unreached] } },
      { ...previous, run: { ...previous.run, results: [failed] } },
    );
    const [result] = folded.run.results;
    expect(result!.status).toBe('failed');
    expect(result!.annotations).toEqual([declared, pushed]);
    expect(result!.attempts.at(-1)!.annotations).toEqual(result!.annotations);
  });

  it('keeps no annotations for a test the --last-failed rerun never reached when the run that reached it had none', () => {
    const previous = sampleReport();
    const { annotations: _none, ...bare } = previous.run.results[0]!;
    const failed: ReportResult = { ...bare, status: 'failed' };
    // Declared since: the rerun lists them though it never reached the test.
    const unreached: ReportResult = { ...bare, status: 'interrupted', annotations: [{ type: 'issue', description: 'added later' }], attempts: [] };
    const folded = foldLastRun(
      { ...previous, run: { ...previous.run, results: [unreached] } },
      { ...previous, run: { ...previous.run, results: [failed] } },
    );
    const [result] = folded.run.results;
    expect(result!.status).toBe('failed');
    expect(result!.annotations).toBeUndefined();
    expect('annotations' in result!).toBe(false);
  });

  it('shows the rerun\'s own annotations for a test it reached', () => {
    const previous = sampleReport();
    const before: ReportResult = { ...previous.run.results[0]!, status: 'failed', annotations: [{ type: 'run', description: 'first' }] };
    const rerun: ReportResult = { ...previous.run.results[0]!, status: 'passed', annotations: [{ type: 'run', description: 'second' }] };
    const folded = foldLastRun(
      { ...previous, run: { ...previous.run, results: [rerun] } },
      { ...previous, run: { ...previous.run, results: [before] } },
    );
    expect(folded.run.results[0]!.status).toBe('flaky');
    expect(folded.run.results[0]!.annotations).toEqual([{ type: 'run', description: 'second' }]);
  });
});
