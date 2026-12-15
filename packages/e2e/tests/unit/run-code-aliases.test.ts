/** `run_code`'s deprecated aliases: an engine that keeps only aliases, and adds nothing to `context`, still has each in scope. */

import type { ToolExecutionOptions } from 'ai';
import { describe, expect, it } from 'vitest';
import { runCodeTool, type RunCodeSession } from '../../src/session-tools/run-code.ts';

/** An attempt over a session with no screens, whose engine keeps `aliases` and no `context` members. */
function aliasOnlyAttempt(aliases: Readonly<Record<string, object>>): ReturnType<RunCodeSession['attempt']> {
  const attempt = {
    runId: 'run-1',
    attemptId: 'attempt-1',
    budget: { capped: (_ms: number, work: () => Promise<unknown>) => work() },
    session: { windows: { addressable: false }, extend: () => undefined },
    agentRuntime: {
      engine: { setDefaultTimeouts: () => () => undefined },
      redact: (text: string) => text,
      redactCut: (text: string) => text,
      config: { credentials: new Map(), actionTimeout: 1_000, assertionTimeout: 1_000, projectRoot: '/project', limits: { maxObservationBytes: 100_000 } },
      steps: { recordEvent: () => undefined, redactText: (text: string) => text },
      secrets: { resolve: () => undefined },
      artifacts: {},
      app: { base: undefined },
    },
    fixtures: { app: {}, screen: {}, services: {} },
    engineAliases: () => aliases,
  };
  return attempt as unknown as ReturnType<RunCodeSession['attempt']>;
}

async function run(code: string, aliases: Readonly<Record<string, object>>): Promise<string> {
  const tool = runCodeTool({
    attempt: () => aliasOnlyAttempt(aliases),
    context: { observe: async () => ({}) as never },
    screen: { update: () => 'screen' },
  });
  const result = (await tool.execute!({ code }, { toolCallId: 'call-1', messages: [] } as unknown as ToolExecutionOptions<unknown>)) as { readonly text: string; readonly failed: boolean };
  expect(result.failed, result.text).toBe(false);
  return result.text;
}

describe('run_code aliases', () => {
  it('binds an alias the engine keeps when it adds nothing to context, and writes its lines under the alias', async () => {
    const calls: string[] = [];
    const browser = { reload: async (): Promise<void> => void calls.push('reload') };
    const text = await run('await browser.reload();\nreturn typeof context;', { browser });
    expect(calls).toEqual(['reload']);
    expect(text).toContain('"undefined"');
    expect(text).toMatch(/^(?:\d+\. )?await browser\.reload\(\);$/m);
  });
});
