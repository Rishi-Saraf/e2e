/**
 * What an engine adds to `context` (`EngineExtension`): its members called
 * on context itself, its metadata and platform, its expectations through
 * `expect(context)`, the same on a `context.create()` child, and a
 * deprecated alias fixture whose calls are the context's.
 */

import { describe, expect, it } from 'vitest';
import { expectable } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

const SUITE = `import { test, expect } from 'e2e';

const check = (what, actual, expected) => {
  if (actual !== expected) throw new Error(what + ': ' + JSON.stringify(actual) + ' is not ' + JSON.stringify(expected));
};

test('calls the engine on context', async ({ app, context, device }) => {
  await app.open();
  check('platform', context.platform, 'bell');
  check('metadata', context.metadata.handle, 0);
  check('no nested member', context.bell, undefined);
  await context.ring('context');
  await device.ring('alias');
  await expect(context).toHaveRung(2);
  const child = await context.create({ name: 'child' });
  check('child platform', child.platform, 'bell');
  check('child metadata', child.metadata.handle, 1);
  await child.ring('child');
  await expect(child).toHaveRung(3);
});
`;

describe('context members', () => {
  it('flattens what the engine adds onto context and its children, and keeps the deprecated alias', async () => {
    const fake = createFakeEngine({
      platform: 'bell',
      extend: (calls) => (handle, step) => {
        const members = expectable(
          {
            ring: step({ name: 'bell.ring', label: (who: string) => who }, async (_call, who: string) => {
              calls.push(`ring:${who}`);
            }),
          },
          () => ({
            toHaveRung: step({ name: 'expect.toHaveRung', kind: 'assertion' }, async (_call, times: number) => {
              const rung = calls.filter((call) => call.startsWith('ring:')).length;
              if (rung !== times) throw new Error(`rung ${rung} times, expected ${times}`);
            }),
          }),
        );
        return { context: members, metadata: { handle: handle.index }, aliases: { device: members } };
      },
    });
    const notices: string[] = [];
    const { outcome, project } = await runProject({ 'tests/bell.e2e.ts': SUITE }, {
      appUrl: FAKE_APP_URL,
      config: engineConfig(fake.engine),
      runOptions: { onEvent: (event) => {
        if (event.type === 'notice') notices.push(event.message);
      } },
    });
    expect(notices.filter((message) => message.includes('device fixture is deprecated'))).toHaveLength(1);
    const result = resultByTitle(outcome, 'calls the engine on context');
    expect(result.attempts[0]?.error).toBeUndefined();
    expect(result.status).toBe('passed');
    expect(fake.extensionCalls).toEqual(['ring:context', 'ring:alias', 'ring:child']);
    expect(result.attempts[0]!.steps.filter((step) => step.api === 'bell.ring').map((step) => step.label)).toEqual(['context', 'alias', 'child']);
    assertValidReport(outcome.report);
    project.cleanup();
  }, 60_000);
});
