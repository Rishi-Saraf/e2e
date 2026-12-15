import { describe, expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/run-types.ts';
import { attemptFixtures, type AttemptFixturesOptions } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

/** The fixtures of one attempt on a blank screen. */
async function runtime(config: Partial<E2EConfig>, options: Omit<AttemptFixturesOptions, 'config'> = {}) {
  const engine = defineEngine({ name: 'fake', version: '1', platform: 'custom', start: startWith({ observe: async () => snapshot([]) }) });
  return (await attemptFixtures(engine, { config, ...options })).fixtures;
}

const conclude = [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];

describe('the built-in agent from its agents entry', () => {
  it('puts system and context in the act prompt', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, system: 'Be careful.', context: 'Plans are called tiers.' } } });
    await fixtures.agent.act('open billing');
    const system = loopCalls[0]!.system;
    expect(system).toContain('Be careful.');
    expect(system).toContain('Project context:\nPlans are called tiers.');
  });

  it('joins the context with the test-level agentContext', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, context: 'Plans are called tiers.' } } }, { agentContext: 'Billing lives under Settings.' });
    await fixtures.agent.act('open billing');
    expect(loopCalls[0]!.system).toContain('Project context:\nPlans are called tiers.\nBilling lives under Settings.');
  });

  it("opens the act prompt with the test's title path and keeps the system message the same across tests", async () => {
    const model = installFakeLoopModel(() => conclude);
    const config = { agents: { default: { model, context: 'Plans are called tiers.' } } };
    await (await runtime(config, { agentContext: 'Billing lives under Settings.', titlePath: ['billing', 'upgrades the plan'] })).agent.act('open billing');
    await (await runtime(config, { agentContext: 'Billing lives under Settings.', titlePath: ['billing', 'downgrades the plan'] })).agent.act('open billing');
    expect(loopCalls[0]!.prompt).toMatch(/^Test: billing > upgrades the plan\n\nExecute this test step: open billing/u);
    expect(loopCalls[1]!.prompt).toMatch(/^Test: billing > downgrades the plan\n/u);
    expect(loopCalls[0]!.system).toContain('Project context:\nPlans are called tiers.\nBilling lives under Settings.');
    expect(loopCalls[0]!.system).not.toContain('Test:');
    expect(loopCalls[1]!.system).toBe(loopCalls[0]!.system);
  });

  it('redacts the title per step, so a secret the collection missed never reaches the act prompt', async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model } }, secrets: { probe: 'hunter2-probe-value' } }, { titlePath: ['uses hunter2-probe-value'] });
    await fixtures.agent.act('open billing');
    expect(loopCalls[0]!.prompt).toMatch(/^Test: uses <secret:probe>\n/u);
    expect(JSON.stringify(loopCalls)).not.toContain('hunter2-probe-value');
  });

  it('puts the title in a judgment prompt after its fixed request, outside its system message', async () => {
    const judge = installFakeModel(() => judgment(true, 'shown'));
    const config = { agents: { default: { model: judge } } };
    await (await runtime(config, { titlePath: ['billing', 'upgrades the plan'] })).agent.assert('the plan is upgraded');
    await (await runtime(config, { titlePath: ['billing', 'downgrades the plan'] })).agent.assert('the plan is downgraded');
    const [first, second] = [fakeCalls[0]!.prompt, fakeCalls[1]!.prompt];
    expect(first).toMatch(/\n\nTest: billing > upgrades the plan\n\n<instruction>\n/u);
    // Two tests share every line before their titles, so a provider can cache them.
    expect(first.slice(0, first.indexOf('Test:'))).toBe(second.slice(0, second.indexOf('Test:')));
    expect(first.indexOf('Test:')).toBeGreaterThan(1000);
    expect(fakeCalls[0]!.system).not.toContain('Test:');
  });

  it("builds each agent from its own entry: another agent's system never leaks in", async () => {
    const model = installFakeLoopModel(() => conclude);
    const fixtures = await runtime({ agents: { default: { model, system: 'Be careful.' }, ux: { model, system: 'Review the layout.' } } });
    await fixtures.agent.act('open billing', { agent: 'ux' });
    expect(loopCalls[0]!.system).toContain('Review the layout.');
    expect(loopCalls[0]!.system).not.toContain('Be careful.');
  });
});
