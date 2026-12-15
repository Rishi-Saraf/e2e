/**
 * The fixture app's counter, an Increment button and the Counter status it
 * counts up, as a fake engine's scripted scene: for the suites whose point is
 * what the runner, the agent, or the cache does around the counter, not what
 * a browser reads off it, so they start no browser.
 */

import type { E2EConfig } from '../../src/index.ts';
import { createFakeEngine, FAKE_APP, type FakeEngineBehavior } from './fake-engine.ts';
import type { ScriptedNode } from './scripted-scene.ts';

/** One entry of a config's `targets`. */
export type Target = NonNullable<E2EConfig['targets']>[number];

/** A target named `name` on a fake engine that shows the counter, starting at 0 in every attempt; `behavior` adds to the engine. */
export function counterTarget(name: string, behavior: Omit<FakeEngineBehavior, 'scene'> = {}): Target {
  const { engine } = createFakeEngine({
    ...behavior,
    scene: () => {
      const counter: ScriptedNode = { id: 'count', role: 'status', name: 'Counter', text: '0' };

      return [
        {
          id: 'increment',
          role: 'button',
          name: 'Increment',
          text: 'Increment',
          on: (action) => {
            if (action.kind === 'tap') {
              counter.text = String(Number(counter.text) + 1);
            }
          },
        },
        counter,
      ];
    },
  });

  return { name, engine, app: FAKE_APP };
}
