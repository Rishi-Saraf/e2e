/**
 * `context.storage` of a context `launch()` opened: the session's persisted
 * storage read and replaced as one opaque Blob, each call a step.
 */

import { ConfigurationError, TestError } from '../internal/errors.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ContextStorage } from '../types/context.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import { redactOpening } from './redact-opening.ts';
import { adoptSecrets, sessionLedger } from './secrecy.ts';
import { rememberStorage, restorableStorage } from './storage-blob.ts';

export function createContextStorage(environment: Pick<AttemptEnvironment, 'config' | 'steps' | 'target' | 'session'>, engine: LocatorEngine): ContextStorage {
  const { config, steps, target, session } = environment;
  const lifecycleMs = (): number => engine.lifecycleTimeout ?? config.timeout;

  /** The engine's storage capability, or `UNSUPPORTED_CAPABILITY` naming `api`. */
  const capability = (api: string) => {
    const { captureState, restoreState } = session;
    if (captureState === undefined || restoreState === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() cannot run on target "${target.name}": engine ${target.engine.name} has no storage capability`);
    }
    return { capture: captureState, restore: restoreState };
  };

  // No report stands between an engine's storage failure and the program, and its cause can carry the stored data: only a sanitized record crosses out.
  return {
    get: () =>
      redactOpening(() =>
        steps.run('app', 'context.storage.get', '', async () => {
          const { capture } = capability('context.storage.get');
          const { data, expiresAt } = await capture(engine.operation(lifecycleMs()));
          rememberStorage(data, sessionLedger(session, config.allSecrets), target, expiresAt);
          return data;
        }),
      ),
    set: (data: unknown) =>
      redactOpening(() =>
        steps.run('app', 'context.storage.set', '', async () => {
          if (!(data instanceof Blob)) throw new TestError('INVALID_ARGUMENT', 'context.storage.set() takes the Blob context.storage.get() returned');
          const secrets = restorableStorage('context.storage.set()', data, target);
          const { restore } = capability('context.storage.set');
          // Before the engine has it: the restored app can echo a value this context never configured.
          adoptSecrets(sessionLedger(session, config.allSecrets), secrets);
          await restore({ data }, engine.operation(lifecycleMs()));
        }),
      ),
    clear: () =>
      redactOpening(() =>
        steps.run('app', 'context.storage.clear', '', () => session.app.reset(engine.operation(lifecycleMs()))),
      ),
  };
}
