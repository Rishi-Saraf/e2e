import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { BASE_RULES } from '@e2e-dev/core/lib/agent/default-agent';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { installFakeLoopModel, loopCalls, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

describe('conditional verdict on the last tap', () => {
  it('keeps the evidence rule for executors without conditional taps', () => {
    expect(BASE_RULES).toContain('Conclude "passed" only when the latest result shows the outcome the step asked for.');
  });

  it.each([
    'keyboard closed', 'truncated before', 'truncated after', 'failed after updating', 'action limit', 'blank summary', 'long summary',
  ])('does not pass on a tap alone with %s', async (scenario) => {
    let taps = 0;
    const limited = scenario === 'action limit';
    const engine = defineEngine({
      name: 'counter',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => {
          const nodes: SemanticNode[] = [
            { ref: { id: 'plus', revision: '' }, role: 'button', name: 'Increment' },
            { ref: { id: 'count', revision: '' }, role: 'status', text: String(taps) },
          ];
          if (scenario === 'keyboard closed' && taps === 0) nodes.push({ ref: { id: 'keys', revision: '' }, role: 'keyboard' });
          return snapshot(nodes, { truncated: scenario === (taps === 0 ? 'truncated before' : 'truncated after') });
        },
        perform: async () => {
          taps += 1;
          if (scenario === 'failed after updating') throw new Error('tap failed after dispatch');
        },
      }),
    });
    const model = installFakeLoopModel(({ turn, prompt }) => {
      const target = nodeIdFor(prompt, /button "Increment"/);
      if (limited && turn === 1) return [{ toolName: 'tap', input: { target } }];
      if (turn === (limited ? 2 : 1)) {
        const finish = scenario === 'blank summary' ? '   ' : scenario === 'long summary' ? 'x'.repeat(2_001) : 'Tapped Increment.';
        return [{ toolName: 'tap', input: { target, finish } }];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'Check the result.' } }];
    });
    const { fixtures } = await attemptFixtures(engine, {
      config: { agents: { default: { model, maxSteps: limited ? 1 : 4, maxModelCalls: 6 } } },
    });
    await expect(fixtures.agent.act(limited ? 'Tap Increment twice.' : 'Tap Increment once.')).rejects.toMatchObject({
      code: limited ? 'STEP_BUDGET_EXHAUSTED' : 'ACTION_FAILED',
    });
    expect(loopCalls).toHaveLength(2);
    expect(taps).toBe(1);
  });
});
