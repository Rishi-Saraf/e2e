import type { Client } from '@e2e-dev/core/lib/run/client';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { compose } from '@e2e-dev/core/lib/run/context';
import { lazily } from '@e2e-dev/core/lib/run/screen-lifecycle';
import type { TestContext } from '../types/context.ts';

/** Validate the selected model only when a test acquires its agent. */
export function testAgent(client: Client) {
  return lazily(() => {
    client.agentRuntime.select(undefined);
    return client.agent;
  });
}

/** The test owns the primary client and tracks any others it opens. */
export function testContext(client: Client, target: string, owner?: { name: string; dispose(): Promise<void> }, agent = testAgent(client)): TestContext {
  return compose<TestContext>(client.context, {
    name: owner?.name ?? 'default',
    target,
    get agent() { return agent(); },
    dispose: () =>
      owner
        ? owner.dispose()
        : Promise.reject(new TestError('INVALID_ARGUMENT', "context.dispose() releases a context that launch() made: the test's own context closes with the test. To close the app while keeping the context, call app.close()")),
    [Symbol.asyncDispose]: () => (owner ? owner.dispose() : Promise.resolve()),
  });
}

/** The fixtures the test's own context holds under the same names: an override of one from `test.extend()` is what the context holds too. */
export const HELD_FIXTURES = ['app', 'screen', 'agent'] as const satisfies readonly (keyof TestContext)[];

/** The values `test.extend()` overrides handed over for some of the fixtures a context holds, by name. */
export type HeldOverrides = Partial<Record<(typeof HELD_FIXTURES)[number], unknown>>;

/** Override the default fixtures. Listed windows always refer to physical screens. */
export function withHeldOverrides<Built extends object>(context: Built, overrides: HeldOverrides): Built {
  return compose<Built>(context, overrides);
}
