/**
 * The change wait an agent action arms before the next settled look. During
 * cached replay, a key that only moves the caret in the text field that
 * already holds focus arms none: its effect shows on the first capture, and a
 * key with nowhere to go (`Shift+End` at the end of the text) would otherwise
 * cost the whole window, while replay's relocation and end-state polling still
 * wait for any delayed control. Live agent steps and every other replayed
 * action still wait for the screen to leave the shape they acted on, so a
 * delayed render (such as a debounced selection toolbar) is read before the
 * next look returns.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type LocatorAction, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { ExecutorObservation, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { AgentCacheContext, ClaimedKey } from '@e2e-dev/core/lib/cache/context';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import { buildTraceEntry, type ActionTrace, type RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** How long after an action the fake app renders its effect: well inside the change wait, well past a held-still look. */
const RENDER_DELAY_MS = 400;
/** Page URL reported by the fake app and recorded on the trace. */
const EDITOR_URL = 'https://fixture.test/editor';

interface Field {
  readonly role?: string;
  readonly focused?: boolean;
  readonly expanded?: boolean;
  readonly readonly?: boolean;
}

interface FakeApp {
  readonly engine: ReturnType<typeof defineEngine>;
  /** Milliseconds between the first action returning and the second action starting. */
  readonly betweenMs: () => number;
  /** Whether the delayed "Saved" status had already been observed when the second action started. */
  readonly sawSavedBeforeFollowUp: () => boolean;
}

/**
 * An app with one text field and a Save button. `reacts` decides whether the
 * first action renders a "Saved" status `RENDER_DELAY_MS` after it returns; a
 * tap on Save renders a "Done" status so a cached replay can verify its end
 * anchor.
 */
function app(field: Field, reacts: (action: LocatorAction) => boolean): FakeApp {
  let renderedAt: number | undefined;
  let savedObserved = false;
  let done = false;
  let firstEndedAt: number | undefined;
  let followUpDelayMs = 0;
  let savedBeforeFollowUp = false;
  const editor: SemanticNode = {
    ref: { id: 'editor', revision: '' },
    role: field.role ?? 'textbox',
    text: 'release approved',
    states: {
      ...(field.focused === true ? { focused: true } : {}),
      ...(field.expanded === undefined ? {} : { expanded: field.expanded }),
      ...(field.readonly === true ? { readonly: true } : {}),
    },
  };
  const save: SemanticNode = { ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' };
  const status: SemanticNode = { ref: { id: 'status', revision: '' }, role: 'status', text: 'Saved' };
  const finished: SemanticNode = { ref: { id: 'done', revision: '' }, role: 'status', text: 'Done' };
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => {
        const nodes: SemanticNode[] = [editor, save];
        if (renderedAt !== undefined && Date.now() >= renderedAt) {
          savedObserved = true;
          nodes.push(status);
        }
        if (done) nodes.push(finished);
        return snapshot(nodes, { location: EDITOR_URL });
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref, action) => {
        if (firstEndedAt !== undefined && ref.id === 'save' && action.kind === 'tap') {
          followUpDelayMs = Date.now() - firstEndedAt;
          savedBeforeFollowUp = savedObserved;
          done = true;
          return;
        }
        if (reacts(action)) renderedAt = Date.now() + RENDER_DELAY_MS;
        firstEndedAt = Date.now();
      },
    }),
  });
  return {
    engine,
    betweenMs: () => followUpDelayMs,
    sawSavedBeforeFollowUp: () => savedBeforeFollowUp,
  };
}

/** A read-only cache context that always serves `trace` as a hit for one step. */
function cachedTrace(trace: ActionTrace): AgentCacheContext {
  const keyHash = 'a'.repeat(64);
  const entry = buildTraceEntry(trace);
  const claim: ClaimedKey = {
    keyHash,
    context: {
      cacheSchema: 'trace-1',
      policyVersion: 'conservative/6',
      project: 'p'.repeat(64),
      platform: 'custom',
      engineName: 'fake',
      appIdentity: 'i'.repeat(64),
      agentContextDigest: 'c'.repeat(64),
    },
    step: {
      testId: 'test',
      targetId: 'fake',
      instructionDigest: instructionDigest('edit the document'),
      paramsDigest: paramsDigest(undefined),
      callIndex: 0,
      agent: 'default',
    },
  };
  return {
    mode: 'read-only',
    store: {
      writable: false,
      read: async () => ({ status: 'hit', entry, bytes: 1 }),
      write: async () => undefined,
    },
    replayEligible: true,
    strict: { advice: 're-record', recordAdvice: 'record' },
    claimKey: () => claim,
    staged: [],
  };
}

/** Replays `first` followed by a tap on Save through the trace cache. */
async function replayAfter(
  fake: FakeApp,
  first: RecordedAction,
): Promise<{ readonly betweenMs: number; readonly sawSaved: boolean }> {
  const trace: ActionTrace = {
    startPath: EDITOR_URL,
    actions: [
      first,
      { name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } },
    ],
    endAnchors: [{ role: 'status', text: 'Done' }],
    summary: 'done',
    executor: { name: 'test' },
  };
  const { fixtures } = await attemptFixtures(fake.engine, {
    cache: cachedTrace(trace),
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep() {
              throw new Error('expected cached replay to finish without invoking the live executor');
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
  return { betweenMs: fake.betweenMs(), sawSaved: fake.sawSavedBeforeFollowUp() };
}

/** Runs one live step that observes, acts once, and observes again; returns the second look. */
async function liveLookAfter(
  fake: FakeApp,
  act: (actions: StepExecutorContext['actions']) => Promise<void>,
): Promise<ExecutorObservation> {
  let after: ExecutorObservation | undefined;
  const { fixtures } = await attemptFixtures(fake.engine, {
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep(context) {
              await context.observe();
              await act(context.actions);
              after = await context.observe();
              return { status: 'passed', summary: 'done' };
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
  if (after === undefined) throw new Error('the step never looked after its action');
  return after;
}

/** Recorded descriptor for the fake editor field. */
function editorTarget(field: Field) {
  return { role: field.role ?? 'textbox', text: 'release approved' };
}

describe('the change wait after an agent action', () => {
  it.each(['Shift+End', 'ArrowLeft', 'Control+Shift+ArrowLeft', 'Home', 'Control+a', 'Meta+a'])(
    'arms none during replay after %s on the focused text field, which changed nothing',
    async (key) => {
      const { betweenMs } = await replayAfter(
        app({ focused: true }, () => false),
        { name: 'press', summary: `press "${key}"`, target: editorTarget({ focused: true }), key },
      );
      expect(betweenMs).toBeLessThan(1_000);
    },
  );

  it('arms none during replay after a caret key on a focused search field, which changed nothing', async () => {
    const field: Field = { role: 'searchbox', focused: true };
    const { betweenMs } = await replayAfter(
      app(field, () => false),
      { name: 'press', summary: 'press "End"', target: editorTarget(field), key: 'End' },
    );
    expect(betweenMs).toBeLessThan(1_000);
  });

  it('still waits during replay for a delayed render after a tap on a button', async () => {
    const { sawSaved } = await replayAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      { name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } },
    );
    expect(sawSaved).toBe(true);
  });

  it.each([
    ['a submit key on the focused field', { focused: true }, 'Enter'],
    ['a key that moves through suggestions', { focused: true }, 'ArrowDown'],
    ['a key with Alt held, a browser\'s back', { focused: true }, 'Alt+ArrowLeft'],
    ['select all with Shift held', { focused: true }, 'Control+Shift+a'],
    ['a caret key on a field without focus', {}, 'ArrowLeft'],
    ['a caret key on a combobox', { role: 'combobox', focused: true }, 'ArrowLeft'],
    ['a caret key on a field that reports an expand state', { focused: true, expanded: false }, 'ArrowLeft'],
    ['a caret key on a read-only field', { focused: true, readonly: true }, 'ArrowLeft'],
  ] satisfies readonly (readonly [string, Field, string])[])('still waits during replay for a delayed render after %s', async (_name, field, key) => {
    const { sawSaved } = await replayAfter(
      app(field, (action) => action.kind === 'press'),
      { name: 'press', summary: `press "${key}"`, target: editorTarget(field), key },
    );
    expect(sawSaved).toBe(true);
  });

  it('still waits during replay for a delayed render after a tap on the focused field, where a device may open its edit menu', async () => {
    const { sawSaved } = await replayAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      { name: 'tap', summary: 'tap editor', target: editorTarget({ focused: true }) },
    );
    expect(sawSaved).toBe(true);
  });

  it.each(['ArrowRight', 'Shift+ArrowRight', 'Shift+End'])(
    'still waits in a live agent step for a delayed render after %s on a focused text field',
    async (key) => {
      const after = await liveLookAfter(
        app({ focused: true }, (action) => action.kind === 'press'),
        (actions) => actions.press({ id: 'editor' }, key),
      );
      expect(after.text).toContain('Saved');
    },
  );

  it('still waits in a live agent step for a delayed render after a tap on a button', async () => {
    const after = await liveLookAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      (actions) => actions.tap({ id: 'save' }),
    );
    expect(after.text).toContain('Saved');
  });
});
