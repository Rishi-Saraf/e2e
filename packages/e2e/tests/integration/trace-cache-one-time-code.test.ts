/**
 * The trace cache on a one-time code split over one box per digit: the page
 * issues a new code on every load, so no digit of it may replay. The first
 * run records the step as gaps from its first box on, and the second hands
 * the whole code to the executor without typing the last run's digits. The
 * same holds when each digit is typed into the focused box (`typeText`, which
 * names no field) on a screen that listed a one-time-code field, and on boxes
 * that declare no purpose, where the pieces typed in a row join into the code
 * the page showed.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { entriesFor, expectPassed, onlyActStep, readEntries } from '../helpers/trace-cache.ts';
import type { ActionTrace } from '@e2e-dev/core/lib/cache/trace';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';

interface CodeRecord {
  calls: number;
  /** Whether the executor's first look found a verdict on a wrong code: a replay typed one. */
  sawIncorrect: boolean;
}

/**
 * As `codeExecutor`, but taps each box and types its digit into the focused
 * field, as a model does with `type` and no target after `tap`, or a custom
 * executor that types at the caret. No model.
 */
function focusedCodeExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'focused-code-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      for (const [index, digit] of [...code].entries()) {
        await context.actions.tap({ id: nodeIdFor(observation.text, new RegExp(`textbox "Digit ${String(index + 1)}"`)) });
        await context.actions.typeText(digit, { replace: false });
      }
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code' };
    },
  };
}

/**
 * Reads the code off the page and types it three and three: the first half
 * into the first box, then Tab and the second half into the focused box. No
 * model.
 */
function halvesExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'halves-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 1"/) }, code.slice(0, 3));
      await context.actions.pressKey('Tab');
      await context.actions.typeText(code.slice(3), { replace: false });
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code' };
    },
  };
}

/**
 * As `halvesExecutor`, but presses Enter in the first box and types the
 * second half into the second by name: an action other than a tap or Tab
 * between two pieces, which ends their run. No model.
 */
function enterBetweenExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'enter-between-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const observation = await context.observe();
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 1"/) }, code.slice(0, 3));
      await context.actions.pressKey('Enter');
      await context.actions.type({ id: nodeIdFor(observation.text, /textbox "Part 2"/) }, code.slice(3));
      return { status: 'passed' as const, summary: 'typed the code' };
    },
  };
}

/** Reads the code off the page and types it one digit per box, as a model does. No model. */
function codeExecutor(record: CodeRecord): StepExecutor {
  return {
    name: 'code-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      let observation = await context.observe();
      record.sawIncorrect ||= observation.text.includes('Incorrect code');
      const code = /Your code is (\d{6})/.exec(observation.text)?.[1];
      if (code === undefined) return { status: 'failed' as const, summary: 'no code on the page' };
      for (const [index, digit] of [...code].entries()) {
        await context.actions.type({ id: nodeIdFor(observation.text, new RegExp(`textbox "Digit ${String(index + 1)}"`)) }, digit);
      }
      observation = await context.observe();
      if (!observation.text.includes('Code verified')) return { status: 'failed' as const, summary: 'the code was not accepted' };
      return { status: 'passed' as const, summary: 'typed the code' };
    },
  };
}

const cases = [
  { agent: 'default', title: 'keeps a code typed one digit per marked box out of replay', pathname: '/one-time-code', executor: codeExecutor },
  { agent: 'focused', title: 'replays the first tap and leaves the focused digit to the executor', pathname: '/one-time-code', executor: focusedCodeExecutor },
  { agent: 'plain', title: 'keeps an unmarked code typed one digit per box out of replay', pathname: '/one-time-code-plain', executor: codeExecutor },
  { agent: 'halves', title: 'keeps a code typed in halves with Tab out of replay', pathname: '/one-time-code-plain?parts=2', executor: halvesExecutor },
  { agent: 'plain-focused', title: 'cuts an unmarked code at the first digit after the tap that focused its box', pathname: '/one-time-code-plain', executor: focusedCodeExecutor },
  { agent: 'labelled', title: 'keeps the whole code out of replay when a digit also appears as a word', pathname: '/one-time-code-plain?label=1&code=482613', executor: codeExecutor },
  { agent: 'enter', title: 'records the two halves separately when Enter sits between them', pathname: '/one-time-code-plain?parts=2&code=482913', executor: enterBetweenExecutor },
  { agent: 'literal', title: 'replays a code the instruction spells out, piece by piece', pathname: '/one-time-code-plain?code=482913', executor: codeExecutor },
] as const;

const instruction = 'type the code shown on the page into the code boxes';
const instructionWithCode = 'type the code 482913 into the code boxes';
const suiteFile = 'tests/code.e2e.ts';
const gap = { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' };

/** Builds a suite with one isolated browser attempt for each typing strategy. */
function suite(includeEnterCase: boolean): string {
  const tests = cases.flatMap(({ agent, title, pathname }) => {
    if (!includeEnterCase && agent === 'enter') return [];
    return [`test(${JSON.stringify(title)}, async ({ agent, screen }) => {
  await screen.navigate(${JSON.stringify(pathname)});
  await agent.act(${JSON.stringify(agent === 'literal' ? instructionWithCode : instruction)}, { agent: ${JSON.stringify(agent)} });
  await expect(screen.getByRole('status')).toHaveText('Code verified');
});`];
  });
  return `import { test, expect } from 'e2e';

${tests.join('\n\n')}
`;
}

describe('trace cache: typing a one-time code', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let recorded: ReadonlyMap<string, ActionTrace['actions']>;
  let replayed: RunOutcome;
  const replayRecords = cases.map<CodeRecord>(() => ({ calls: 0, sawIncorrect: false }));

  /** All cases use fresh browser contexts over the same fixture server. */
  const options = (records: CodeRecord[]) => ({
    appUrl: app.url,
    config: {
      tests: 'tests/**/*.e2e.ts',
      workers: 1,
      agents: Object.fromEntries(cases.map(({ agent, executor }, index) => [agent, { executor: executor(records[index]!) }])),
      cache: 'read-write' as const,
    },
  });

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ [suiteFile]: suite(true) });
    const first = await runExisting(project, options(cases.map(() => ({ calls: 0, sawIncorrect: false }))));
    expectPassed(first);
    expect(readEntries(project)).toHaveLength(cases.length);
    recorded = new Map(cases.map(({ title }) => [title, entriesFor(project, title)[0]!.payload.actions]));

    writeFileSync(path.join(project.dir, suiteFile), suite(false), 'utf8');
    replayed = await runExisting(project, options(replayRecords));
    expectPassed(replayed);
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it.each(cases.map((scenario, index) => ({ ...scenario, index })))('$title', ({ agent, title, executor, index }) => {
    const actions = recorded.get(title);
    if (agent === 'enter') {
      expect(actions?.map((action) => ('value' in action ? `${action.name} ${action.value}` : action.name))).toEqual(['type 482', 'pressKey', 'type 913']);
      return;
    }

    const step = onlyActStep(replayed, title);
    if (agent === 'literal') {
      expect(actions?.map((action) => ('value' in action ? action.value : action.name))).toEqual(['4', '8', '2', '9', '1', '3']);
      expect(replayRecords[index]?.calls).toBe(0);
      expect(step.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 6, totalActions: 6 });
      return;
    }

    expect(replayRecords[index]).toEqual({ calls: 1, sawIncorrect: false });
    if (executor === focusedCodeExecutor) {
      expect(actions).toEqual([expect.objectContaining({ name: 'tap' }), gap]);
      expect(step.cache).toMatchObject({ mode: 'agent-concluded', reason: 'gap', derived: 'minted-token', replayedActions: 1 });
    } else {
      expect(actions).toEqual([gap]);
      expect(step.cache).toMatchObject({ mode: 'missed', reason: 'gap', totalActions: 1 });
      if (agent !== 'default') expect(step.cache?.derived).toBe('minted-token');
    }
  });
});
