/**
 * Secrets resolved by a named launch stay redacted until the test ends,
 * even after the client closes. Standalone launches from @e2e-dev/core
 * have their own lifetime and stay out of the test report.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { contentsUnder, resultByTitle, runProject } from '../helpers/run-project.ts';

const CODE_VALUE = 'one-time-code-558201';

const MADE = `import { test, expect, secrets } from 'e2e';

test('the test session shows a value only a context it closed resolved', async ({ app, screen, launch }) => {
  await app.open();
  const guest = await launch({ name: 'guest' });
  await guest.screen.navigate('/');
  await guest.screen.getByLabel('Code').fill(secrets.get('CODE'));
  await guest.close();
  globalThis.madeContextSecretTree = await screen.tree();
  await expect(screen.getByText('never on the screen')).toBeVisible();
});
`;

describe('secrets of a context a test made and closed', { timeout: 60_000 }, () => {
  it.each(['fake', 'other'])('stay redacted after a launch on %s closes', async (target) => {
    const fake = createFakeEngine({
      scene: () => [
        { id: 'sms', role: 'paragraph', name: '', text: `your code is ${CODE_VALUE}` },
        { id: 'code', role: 'textbox', name: 'Code', value: '' },
      ],
    });
    const { outcome, project } = await runProject(
      { 'tests/made.e2e.ts': MADE.replace("name: 'guest'", `name: 'guest', target: '${target}'`) },
      {
        config: {
          targets: ['fake', 'other'].map((name) => ({ name, engine: fake.engine, app: FAKE_APP })),
          secrets: { CODE: () => CODE_VALUE }, trace: 'on', actionTimeout: 300, assertionTimeout: 200,
        },
        runOptions: { targetIds: ['fake'] },
      },
    );
    try {
      expect(resultByTitle(outcome, 'the test session shows a value only a context it closed resolved').attempts[0]?.error?.code).toBe('ASSERTION_FAILED');
      expect((globalThis as { madeContextSecretTree?: string }).madeContextSecretTree).toContain('your code is <secret:CODE>');
      expect(JSON.stringify(outcome)).not.toContain(CODE_VALUE);
      for (const [file, content] of contentsUnder(path.join(project.dir, '.e2e'))) expect(content, file).not.toContain(CODE_VALUE);
    } finally {
      delete (globalThis as { madeContextSecretTree?: string }).madeContextSecretTree;
      project.cleanup();
    }
  });
});

describe('launch() and a running e2e test', { timeout: 60_000 }, () => {
  it('leaves a launched context open for the caller and keeps its steps and video out of the report', async () => {
    const fake = createFakeEngine({ video: true });
    const { outcome, project } = await runProject(
      {
        'tests/launch.e2e.ts': `import { test } from 'e2e';
import { launch, type Context } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';

let standalone: Context;

test('launch inside a test', async ({ screen }) => {
  await screen.navigate('/reported');
  standalone = await launch(createFakeEngine({ video: true }).engine, { app: FAKE_APP });
  await standalone.screen.navigate('/standalone');
});

test.afterAll(async () => {
  await using context = standalone;
  await context.screen.navigate('/after-test');
});
`,
      },
      { config: engineConfig(fake.engine, { video: 'on' }) },
    );
    try {
      const attempt = resultByTitle(outcome, 'launch inside a test').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      expect(outcome.report.run.errors).toEqual([]);
      expect(attempt.steps.map((step) => [step.actor, step.label])).toEqual([[undefined, '/reported']]);
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos.map((video) => video.actor)).toEqual([undefined]);
    } finally {
      project.cleanup();
    }
  });

  it('keeps a standalone worker fixture separate from a client named launch-1', async () => {
    const fake = createFakeEngine();
    const { outcome, project } = await runProject(
      {
        'tests/allowed.e2e.ts': `import { test as base, expect } from 'e2e';
import { launch } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';

const test = base.extend<{}, { openStandalone: (path: string) => Promise<void> }>({
  openStandalone: [async ({}, use) => {
    const launched = await launch(createFakeEngine().engine, { app: FAKE_APP });
    try {
      await use(async (target) => { await launched.screen.navigate(target); });
    } finally {
      await launched.close();
    }
  }, { scope: 'worker' }],
});

test('allows a launch-1 context and a worker fixture launch', async ({ app, openStandalone, launch }) => {
  await app.open();
  await openStandalone('/standalone-1');
  const named = await launch({ name: 'launch-1' });
  await named.app.open();
  await named.close();
});

test('keeps the worker fixture launch open across tests without mirroring its steps', async ({ app, openStandalone }) => {
  await app.open();
  await openStandalone('/standalone-2');
});
`,
      },
      { config: engineConfig(fake.engine) },
    );
    try {
      const first = resultByTitle(outcome, 'allows a launch-1 context and a worker fixture launch');
      const second = resultByTitle(outcome, 'keeps the worker fixture launch open across tests without mirroring its steps');
      expect(first.status, JSON.stringify(first.attempts[0]?.error)).toBe('passed');
      expect(second.status, JSON.stringify(second.attempts[0]?.error)).toBe('passed');
      expect(first.attempts[0]!.steps.some((step) => step.actor === 'launch-1')).toBe(true);
      expect(first.attempts[0]!.steps.some((step) => step.label.includes('/standalone-1'))).toBe(false);
      expect(second.attempts[0]!.steps.some((step) => step.label.includes('/standalone-2'))).toBe(false);
    } finally {
      project.cleanup();
    }
  });
});
