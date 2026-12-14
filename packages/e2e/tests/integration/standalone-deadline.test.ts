/** A bounded standalone session (`e2e mcp` passes `timeoutMs`) times out at its deadline. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineHandle } from '@e2e-dev/core/engine';
import { resolveProjectConfig } from '@e2e-dev/core/lib/config/resolve';
import { openWorker, type WorkerScope } from '@e2e-dev/core/lib/run/worker-scope';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { openClientSession } from '@e2e-dev/core/lib/run/client-session';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('standalone session deadline', { timeout: 30_000 }, () => {
  let dir = '';
  let workers: WorkerScope[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'deadline-'));
    workers = [];
  });

  afterEach(async () => {
    for (const opened of workers) await opened.close();
  });

  async function openOn(engine: EngineHandle) {
    const config = resolveProjectConfig({ targets: [{ name: 'fake', engine, app: FAKE_APP }], actionTimeout: 30_000 }, { projectRoot: dir, env: {} });
    const opened = await openWorker({ config, target: config.targets[0]!, headed: false, env: {}, signal: new AbortController().signal });
    workers.push(opened);
    return (timeoutMs: number) => openClientSession(opened.engine, {
      timeoutMs, signal: new AbortController().signal,
      identity: (id) => ({ testId: 'deadline', segments: [id] }),
    });
  }

  it('cuts an operation the engine never finishes when its timer fires, then opens the next session', async () => {
    const fake = createFakeEngine({ perform: () => new Promise<never>(() => undefined) });
    const open = await openOn(fake.engine);
    const attempt = await open(100);
    const started = Date.now();
    await expect(createFixtures(attempt.environment).fixtures.screen.getByRole('button', 'Submit').click()).rejects.toMatchObject({ code: 'TEST_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(attempt.signal.aborted).toBe(true);
    expect(await attempt.close()).toContainEqual(expect.objectContaining({ code: 'TEST_TIMEOUT', message: 'session timed out after 100 ms' }));
    const next = await open(5_000);
    expect(await next.close()).toEqual([]);
  });

  it('times out a session closed past its deadline before its timer ran', async () => {
    const fake = createFakeEngine();
    const open = await openOn(fake.engine);
    const attempt = await open(20);
    // Holding the event loop past the deadline keeps its timer from running before close.
    const busyUntil = Date.now() + 60;
    while (Date.now() < busyUntil) { /* busy */ }
    expect(attempt.signal.aborted).toBe(false);
    expect(await attempt.close()).toEqual([expect.objectContaining({ code: 'TEST_TIMEOUT', message: 'session timed out after 20 ms' })]);
  });

  it('ends a session closed within its deadline with no failure', async () => {
    const fake = createFakeEngine();
    const open = await openOn(fake.engine);
    const attempt = await open(5_000);
    expect(await attempt.close()).toEqual([]);
    expect(attempt.signal.aborted).toBe(true);
  });
});
