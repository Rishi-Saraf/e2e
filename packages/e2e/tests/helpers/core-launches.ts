import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

/** Gives each test a fresh working directory and closes its contexts afterward. */
export function useCoreLaunches() {
  let dir = '';
  let launched: { close(): Promise<void> }[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'core-'));
    launched = [];
  });

  afterEach(async () => {
    for (const opened of launched) await opened.close().catch(() => undefined);
  });

  async function host<Engine extends Parameters<typeof launch>[0]>(engine: Engine, options: Parameters<typeof launch>[1] = {}): Promise<Context<Engine>> {
    const opened = await launch(engine, { cwd: dir, ...options });
    launched.push(opened);
    return opened;
  }

  return { host, projectDir: () => dir };
}
