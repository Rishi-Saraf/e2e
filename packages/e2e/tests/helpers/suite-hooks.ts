/** Suite hooks for a `RealmManager` with no executor behind it: each hook gets `platform` alone. */

import { runHook, type SuiteHookRunner } from '../../src/run/realm.ts';

export function plainSuiteHooks(platform = 'web'): SuiteHookRunner {
  return {
    run: (hook, timeoutMs) => runHook(`${hook.kind} hook`, () => hook.fn({ platform }), timeoutMs),
  };
}
