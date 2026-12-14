/** Downloads as an attempt keeps them: numbered names that never repeat in a shared directory, and only allow-listed extensions. */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionDownloadEvent, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { createAttemptArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { routeDownloads } from '@e2e-dev/core/lib/run/downloads';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/fixtures';

type Sink = (download: SessionDownloadEvent) => Promise<void> | void | (() => Promise<void>);

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-downloads-'));
  scratch.push(dir);
  return dir;
}

/** A session whose downloads route to `sink` and whose route `push` hands one, settling once it is written. */
function sessionRoute() {
  let sink: Sink | undefined;
  const session = { downloads: { route: (next: Sink) => void (sink = next) } } as unknown as TargetSession;
  return {
    session,
    push: async (download: SessionDownloadEvent) => {
      const task = sink?.(download);
      await (typeof task === 'function' ? task() : task);
    },
  };
}

/** Routes a session's downloads to a sink over `dir`; `registered` lists each path registered. */
function routed(dir: string) {
  const { session, push } = sessionRoute();
  const registered: string[] = [];
  const artifacts: Pick<ArtifactSink, 'dir' | 'register'> = {
    dir,
    register: (_kind, relative) => {
      registered.push(relative);
      return `a${String(registered.length)}`;
    },
  };
  routeDownloads(session, artifacts as ArtifactSink, () => ({ stepId: undefined, attach: () => undefined }), () => undefined);
  return { push, registered };
}

const download = (text: string, suggestedFilename?: string): SessionDownloadEvent => ({ data: new Blob([text]), ...(suggestedFilename === undefined ? {} : { suggestedFilename }) });

describe('download artifacts', () => {
  it('numbers downloads past what the shared directory holds, so neither a later serial member nor one writing at once overwrites another', async () => {
    const shared = directory();
    const first = routed(shared);
    await first.push(download('first', 'a.csv'));
    await first.push(download('second', 'b.csv'));
    // The next member of the group routes the same session into the same directory afresh, and two write at once.
    const second = routed(shared);
    await Promise.all([second.push(download('third', 'c.csv')), first.push(download('fourth', 'd.csv'))]);
    expect([...first.registered, ...second.registered].toSorted()).toEqual(['001.csv', '002.csv', '003.csv', '004.csv'].map((name) => path.join('downloads', name)));
    expect(readFileSync(path.join(shared, 'downloads', '001.csv'), 'utf8')).toBe('first');
    expect(readdirSync(path.join(shared, 'downloads')).map((name) => readFileSync(path.join(shared, 'downloads', name), 'utf8')).toSorted()).toEqual(['first', 'fourth', 'second', 'third']);
  });

  it('keeps only an allow-listed extension, so a page cannot put a secret into a report path', async () => {
    const suggested = ['report.CSV', 'invoice.pdf', 'token.sk_live_51Habc', 'dump.ghp1234567890abcd', '..', 'noextension', '.txt', '/tmp/dl/.json', '.sk_live_51Habc'];
    const { push, registered } = routed(directory());
    for (const name of suggested) await push(download('payload', name));
    await push(download('payload'));
    expect(registered.map((relative) => path.basename(relative))).toEqual(['001.csv', '002.pdf', '003', '004', '005', '006', '007.txt', '008.json', '009', '010']);
  });

  it('scans a download whose name is only a kept text extension for secrets before it writes it', async () => {
    const secret = 'dotfile-download-secret-7731';
    const ledger = new SecretLedger([['api-key', secret]]);
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1', ledger: () => ledger });
    const { session, push } = sessionRoute();
    routeDownloads(session, artifacts.sink, () => ({ stepId: undefined, attach: () => undefined }), () => ledger);
    await push(download(`token=${secret}\n`, '.txt'));
    await artifacts.settle();
    const [record] = artifacts.records;
    expect(record).toMatchObject({ kind: 'download', mediaType: 'text/plain', path: 'web/test-1/attempt-0/downloads/001.txt', redaction: 'complete' });
    expect(readFileSync(path.join(artifacts.dir, 'downloads', '001.txt'), 'utf8')).not.toContain(secret);
  });

  it('hands the sink the label its own scan earned, so the sink never scans the written file again', async () => {
    const secret = 'prescanned-download-secret-5521';
    const ledger = new SecretLedger([['api-key', secret]]);
    const dir = directory();
    const { session, push } = sessionRoute();
    const registrations: unknown[] = [];
    const sink: Pick<ArtifactSink, 'dir' | 'register'> = {
      dir,
      register: (_kind, _relative, registration) => {
        registrations.push(registration);
        return 'a1';
      },
    };
    routeDownloads(session, sink as ArtifactSink, () => ({ stepId: undefined, attach: () => undefined }), () => ledger);
    await push(download(`token=${secret}\n`, 'export.csv'));
    await push(download('binary', 'archive.zip'));
    expect(registrations).toEqual([{ redaction: 'complete' }, {}]);
    expect(readFileSync(path.join(dir, 'downloads', '001.csv'), 'utf8')).not.toContain(secret);
  });

  it('keeps the label a producer registers a download with and leaves its file unread', async () => {
    const secret = 'unscanned-download-secret-9014';
    const ledger = new SecretLedger([['api-key', secret]]);
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1', ledger: () => ledger });
    mkdirSync(path.join(artifacts.dir, 'downloads'), { recursive: true });
    writeFileSync(path.join(artifacts.dir, 'downloads', '001.txt'), `token=${secret}\n`);
    artifacts.sink.register('download', 'downloads/001.txt', { redaction: 'incomplete' });
    await artifacts.settle();
    expect(artifacts.records[0]).toMatchObject({ kind: 'download', redaction: 'incomplete' });
    // Unscanned: the sink trusted the label and never rewrote the file.
    expect(readFileSync(path.join(artifacts.dir, 'downloads', '001.txt'), 'utf8')).toContain(secret);
  });

  it('attributes a late download to the step captured when the event fired, for both producer and onDownload', async () => {
    let activeStep: string | undefined = 'step-wait';
    const attached: string[] = [];
    const seen: { stepId?: string | undefined }[] = [];
    const artifacts = createAttemptArtifacts({
      artifactsRoot: directory(),
      segments: ['web', 'test-1', 'attempt-0'],
      attemptId: 'attempt-1',
      currentStepId: () => activeStep,
      onDownload: (entry) => { seen.push(entry); },
    });
    let sink: Sink | undefined;
    const session = { downloads: { route: (next: Sink) => void (sink = next) } } as unknown as TargetSession;
    routeDownloads(session, artifacts.sink, () => {
      const captured = activeStep;
      return { stepId: captured, attach: (id) => attached.push(id) };
    }, () => undefined);

    const write = sink!(download('hello', 'report.csv'));
    // The step ends before the async Blob write finishes.
    activeStep = undefined;
    await (typeof write === 'function' ? write() : write);
    await artifacts.settle();

    expect(attached).toHaveLength(1);
    expect(artifacts.records[0]?.producer).toEqual({ kind: 'step', stepId: 'step-wait' });
    expect(seen).toEqual([expect.objectContaining({ stepId: 'step-wait' })]);
  });
});
