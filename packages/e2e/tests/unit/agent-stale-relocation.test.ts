/**
 * An agent action on a node the engine reports stale: re-found and retried
 * only when the engine says the action may be retried (`retryable`), never
 * when it says the action must not repeat.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** An engine whose first tap is `NODE_STALE` with `retryable`, and whose second observation mounts a fresh node id. */
function staleOnce(retryable: boolean) {
  const counts = { observe: 0, perform: 0 };
  const performedIds: string[] = [];
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        counts.observe += 1;
        return snapshot([{ ref: { id: `save-${counts.observe}`, revision: '' }, role: 'button', name: 'Save' }]);
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        counts.perform += 1;
        performedIds.push(ref.id);
        if (counts.perform === 1) throw new EngineError('NODE_STALE', 'the row remounted', { retryable });
      },
    }),
  });
  return { engine, counts, performedIds };
}

/** Runs one agent step that observes and taps the current `save` node, keeping what the tap threw. */
async function tapSave(
  { engine, counts }: ReturnType<typeof staleOnce>,
): Promise<{ readonly failure: unknown; readonly tappedId: string }> {
  let failure: unknown;
  let tappedId = '';
  const executor: StepExecutor = {
    name: 'test',
    async runStep(context) {
      await context.observe();
      tappedId = `save-${counts.observe}`;
      await context.actions.tap({ id: tappedId }).catch((cause: unknown) => {
        failure = cause;
      });
      return { status: 'passed', summary: 'tapped' };
    },
  };
  const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { executor } } } });
  await fixtures.agent.act('tap save');
  return { failure, tappedId };
}

describe('agent action on a stale node', () => {
  it('re-finds the node and retries when the engine says the action may be retried', async () => {
    const fake = staleOnce(true);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toBeUndefined();
    expect(fake.counts.perform).toBe(2);
    expect(fake.performedIds).toEqual([tappedId, `save-${fake.counts.observe}`]);
    expect(fake.performedIds[1]).not.toBe(fake.performedIds[0]);
  });

  it('neither re-finds the node nor retries when the engine says the action must not repeat', async () => {
    const fake = staleOnce(false);
    const { failure, tappedId } = await tapSave(fake);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND', cause: { code: 'NODE_STALE', message: 'the row remounted' } });
    expect(fake.counts.perform).toBe(1);
    expect(fake.performedIds).toEqual([tappedId]);
    // No extra observation after the one that produced `tappedId`.
    expect(`save-${fake.counts.observe}`).toBe(tappedId);
  });
});
