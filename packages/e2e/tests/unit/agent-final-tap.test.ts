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

  it('accepts a quoted button name when the whole instruction is one click', async () => {
    let clicks = 0;
    const engine = defineEngine({
      name: 'editor',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => snapshot([
          { ref: { id: 'save', revision: '' }, role: 'button', name: 'Save draft' },
          { ref: { id: 'count', revision: '' }, role: 'status', text: String(clicks) },
        ]),
        perform: async () => { clicks += 1; },
      }),
    });
    const model = installFakeLoopModel(({ prompt }) => [
      { toolName: 'tap', input: { target: nodeIdFor(prompt, /button "Save draft"/), finish: 'Clicked Save draft.' } },
    ]);
    // The loop reserves the last two turns for complete_step.
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { model, maxModelCalls: 3 } } } });
    await fixtures.agent.act('Click "Save draft".');
    expect(loopCalls).toHaveLength(1);
    expect(clicks).toBe(1);
  });

  it.each([
    'keyboard closed', 'measured keyboard closed', 'truncated before', 'truncated after',
    'failed after updating', 'action limit', 'blank summary', 'long summary', 'requested outcome', 'system verification',
    'wrong button', 'more actions',
  ])('does not pass on a tap alone with %s', async (scenario) => {
    let taps = 0;
    const limited = scenario === 'action limit';
    const verify = scenario === 'requested outcome' || scenario === 'system verification';
    const engine = defineEngine({
      name: 'counter',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => {
          const nodes: SemanticNode[] = [
            { ref: { id: 'plus', revision: '' }, role: 'button', name: 'Increment' },
            { ref: { id: 'count', revision: '' }, role: 'status', text: verify && taps > 0 ? 'Request rejected' : String(taps) },
          ];
          if (scenario === 'keyboard closed' && taps === 0) nodes.push({ ref: { id: 'keys', revision: '' }, role: 'keyboard' });
          return snapshot(nodes, {
            truncated: scenario === (taps === 0 ? 'truncated before' : 'truncated after'),
            ...(scenario === 'measured keyboard closed' ? { keyboardVisible: taps === 0 } : {}),
          });
        },
        perform: async () => {
          taps += 1;
          if (scenario === 'failed after updating') throw new Error('tap failed after dispatch');
        },
      }),
    });
    const model = installFakeLoopModel(({ turn, prompt }) => {
      const target = nodeIdFor(prompt, /button "Increment"/);
      if (turn === 1 && (limited || scenario === 'system verification')) return [{ toolName: 'tap', input: { target } }];
      if (turn === (limited ? 2 : 1)) {
        const finish = scenario === 'blank summary' ? '   ' : scenario === 'long summary' ? 'x'.repeat(2_001) : 'Tapped Increment.';
        return [{ toolName: 'tap', input: { target, finish } }];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'Check the result.' } }];
    });
    const agent = { model, maxSteps: limited ? 1 : 4, maxModelCalls: 6 };
    const system = 'Verify every claim on screen before concluding a step.';
    const { fixtures } = await attemptFixtures(engine, {
      config: { agents: { default: scenario === 'system verification' ? { ...agent, system } : agent } },
    });
    const instructions: Record<string, string> = {
      'action limit': 'Tap Increment twice.',
      'requested outcome': 'Tap Increment and verify the count is one.',
      'wrong button': 'Tap Decrement once.',
      'more actions': 'Tap Increment, then tap Continue.',
    };
    await expect(fixtures.agent.act(instructions[scenario] ?? 'Tap Increment once.')).rejects.toMatchObject({
      code: limited ? 'STEP_BUDGET_EXHAUSTED' : 'ACTION_FAILED',
    });
    expect(loopCalls).toHaveLength(2);
    if (verify) expect(loopCalls[1]!.toolResults.join(' ')).toContain('Request rejected');
    if (scenario === 'system verification') {
      expect(loopCalls[0]!.system).toContain(system);
      expect(loopCalls[0]!.system).not.toContain('Click "Save draft"');
    }
    expect(taps).toBe(1);
  });
});
