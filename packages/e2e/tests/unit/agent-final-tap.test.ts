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

  it.each(['Draft saved', 'Saving draft', 'Save rejected', 'disabled button'])('checks a single quoted click against the result: %s', async (result) => {
    let clicks = 0;
    const confirmed = result === 'Draft saved';
    const disabled = result === 'disabled button';
    const engine = defineEngine({
      name: 'editor',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => snapshot([
          { ref: { id: 'save', revision: '' }, role: 'button', name: 'Save draft', states: { disabled: disabled && clicks > 0 } },
          {
            ref: { id: 'notice', revision: '' }, role: 'status', name: 'Progress', testId: 'save-status',
            text: clicks === 0 || disabled ? 'Unsaved changes' : result,
          },
        ]),
        perform: async () => { clicks += 1; },
      }),
    });
    const model = installFakeLoopModel(({ turn, prompt }) => turn === 1
      ? [{ toolName: 'tap', input: { target: nodeIdFor(prompt, /button "Save draft"/), finish: 'Draft saved' } }]
      : [{ toolName: 'complete_step', input: { status: 'failed', summary: 'The save was not confirmed.' } }]);
    // The loop reserves the last two turns for complete_step.
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { model, maxModelCalls: 3 } } } });
    const step = fixtures.agent.act('Click "Save draft".');
    if (confirmed) {
      await expect(step).resolves.toMatchObject({ summary: 'Tapped the button. The status now reads "Draft saved".' });
      expect(loopCalls).toHaveLength(1);
    } else {
      await expect(step).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      expect(loopCalls).toHaveLength(2);
      expect(loopCalls[1]!.toolResults.join(' ')).toContain(disabled ? 'disabled' : result);
    }
    expect(clicks).toBe(1);
  });

  it('reads the result after a previous action even when a second tap shows the predicted status', async () => {
    let taps = 0;
    const engine = defineEngine({
      name: 'counter',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => snapshot([
          { ref: { id: 'plus', revision: '' }, role: 'button', name: 'Increment' },
          { ref: { id: 'count', revision: '' }, role: 'status', text: String(taps) },
        ]),
        perform: async () => { taps += 1; },
      }),
    });
    const model = installFakeLoopModel(({ turn, prompt }) => {
      const target = nodeIdFor(prompt, /button "Increment"/);
      if (turn === 1) return [{ toolName: 'tap', input: { target } }];
      if (turn === 2) return [{ toolName: 'tap', input: { target, finish: '2' } }];
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'Incremented twice.' } }];
    });
    const { fixtures } = await attemptFixtures(engine, { config: { agents: { default: { model } } } });
    await expect(fixtures.agent.act('Tap Increment once.')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(taps).toBe(2);
    expect(loopCalls).toHaveLength(3);
  });

  it.each([
    'keyboard closed', 'measured keyboard closed', 'lost keyboard reading', 'truncated before', 'truncated after',
    'failed after updating', 'action limit', 'blank summary', 'long summary', 'requested outcome', 'system verification',
    'wrong button', 'more actions', 'different role', 'additional change', 'already visible', 'changed status label',
  ])('does not pass on a tap alone with %s', async (scenario) => {
    let taps = 0;
    const limited = scenario === 'action limit';
    const verify = scenario === 'requested outcome' || scenario === 'system verification';
    const count = scenario === 'long summary' ? 'x'.repeat(1_980) : '1';
    const finalText = verify ? 'Request rejected' : count;
    const engine = defineEngine({
      name: 'counter',
      version: '1',
      platform: 'custom',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => {
          const nodes: SemanticNode[] = [
            { ref: { id: 'plus', revision: '' }, role: 'button', name: 'Increment' },
            {
              ref: { id: 'count', revision: '' },
              role: scenario === 'different role' ? 'heading' : 'status',
              ...(scenario === 'changed status label' ? { name: taps === 0 ? 'Saved drafts' : 'Failed saves' } : {}),
              text: taps === 0 ? '0' : finalText,
            },
          ];
          if (scenario === 'keyboard closed' && taps === 0) nodes.push({ ref: { id: 'keys', revision: '' }, role: 'keyboard' });
          if (scenario === 'additional change' && taps > 0) nodes.push({ ref: { id: 'error', revision: '' }, role: 'alert', text: 'Rejected' });
          if (scenario === 'already visible') nodes.push({ ref: { id: 'existing', revision: '' }, role: 'status', text: 'Already here' });
          return snapshot(nodes, {
            truncated: scenario === (taps === 0 ? 'truncated before' : 'truncated after'),
            ...(scenario === 'measured keyboard closed' ? { keyboardVisible: taps === 0 } : {}),
            ...(scenario === 'lost keyboard reading' && taps === 0 ? { keyboardVisible: true } : {}),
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
        const values: Record<string, string> = {
          'blank summary': '   ',
          'already visible': 'Already here',
        };
        const finish = values[scenario] ?? finalText;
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
    if (scenario === 'changed status label') expect(loopCalls[1]!.toolResults.join(' ')).toContain('Failed saves');
    if (scenario === 'system verification') {
      expect(loopCalls[0]!.system).toContain(system);
      expect(loopCalls[0]!.system).not.toContain('finish field');
    }
    expect(taps).toBe(1);
  });
});
