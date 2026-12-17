/** The test-only operations around a single automation client. */
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { createClient, type ClientEnvironment } from '@e2e-dev/core/lib/run/client';
import { lazily } from '@e2e-dev/core/lib/run/screen-lifecycle';
import type { SetupSession, TestFixtures } from '../types/fixtures.ts';
import { testAgent, testContext } from './test-context.ts';
import { createRequest } from './request.ts';

type AttemptFixtures = TestFixtures & { readonly session: SetupSession };

type TestEnvironment = ClientEnvironment & {
  readonly launch?: TestFixtures['launch'];
  readonly saveSession?: ((name: string) => Promise<void>) | undefined;
};

/** Preserve lazy acquisition and share the exact app and screen objects with context. */
export function createFixtures(environment: TestEnvironment) {
  const client = createClient(environment);
  const agent = testAgent(client);
  const context = lazily(() => testContext(client, environment.target.name, undefined, agent));
  const request = lazily(() => createRequest({ environment, lifetime: environment.attempt.signal, actionTimeout: client.actionTimeout }));
  const fixtures: AttemptFixtures = {
    get agent() { return agent(); },
    get app() { return client.app; },
    get screen() { return client.screen; },
    launch: environment.launch ?? (async () => { throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'launch() needs a running test'); }),
    get context() { return context(); },
    get request() { return request(); },
    platform: environment.target.platform,
    services: client.services,
    session: {
      async save(name) {
        const { saveSession } = environment;
        if (!saveSession) throw new ConfigurationError('INVALID_CONFIG', 'session.save() is only available inside setup tests');
        await environment.steps.run('session', 'session.save', name, () => saveSession(name));
      },
    },
  };
  return { fixtures, agentRuntime: client.agentRuntime };
}
