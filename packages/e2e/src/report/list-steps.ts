/**
 * Renders one agent step and its calls for the list reporter: the same
 * finished step prints in a CI log, in a file block, and in the live window,
 * each at its own indent, so nothing here knows where the line lands.
 */

import type { StepPrompt } from '../run/step-hold.ts';
import type { PausedStep, RunEventOf } from '../run/events.ts';
import type { StepRecord } from '@e2e-dev/core/lib/run/steps';
import { missesEveryRun } from '@e2e-dev/core/lib/cache/decide';
import { modelLabel } from '@e2e-dev/core/lib/config/agent';
import { sanitizeText, truncateUtf8 } from '@e2e-dev/core/lib/internal/errors';
import { collapseText } from '@e2e-dev/core/lib/internal/text';
import {
  bounded,
  F_CHECK,
  F_CROSS,
  fitColumns,
  formatTime,
  formatTokens,
  terminalColumns,
  visibleWidth,
  withActor,
  type Colors,
} from './format.ts';
import type { ConfiguredModel, ListedStep, ReplayNotice, ShownEvent, StepOutcome } from './list-model.ts';

/** Step labels stay one glanceable line; the report holds the full text. */
const MAX_STEP_LABEL_COLUMNS = 72;
/** Recording model labels stay on one bounded terminal line. */
const MAX_RECORDED_MODEL_COLUMNS = 120;
/** A clipped step line keeps at least this much of its label, however narrow the terminal. */
const MIN_STEP_LABEL_COLUMNS = 24;
/** Columns a step line spends around its label: the quotes and the space before the tail. */
const LABEL_CHROME = 3;
/** A finished model turn. */
const F_MODEL = '•';
/** A tool call the model made. */
const F_TOOL = '›';
const F_INPUT = '↑';
const F_OUTPUT = '↓';
/** Columns the ` · ` between a turn's timing and its reasoning excerpt takes. */
const REASONING_SEPARATOR_WIDTH = 3;
/** A narrower clip than this hides more than it says; the excerpt is dropped instead. */
const MIN_REASONING_COLUMNS = 24;

/** One-line step label; `maxColumns` clips it further to fit a row. */
export function fitLabel(label: string, maxColumns = MAX_STEP_LABEL_COLUMNS): string {
  return fitColumns(collapseText(label), Math.min(MAX_STEP_LABEL_COLUMNS, Math.max(MIN_STEP_LABEL_COLUMNS, maxColumns)));
}

/** One-line, quoted step label; `maxColumns` clips it further to fit a row. */
export function quotedLabel(label: string, maxColumns?: number): string {
  return `"${fitLabel(label, maxColumns)}"`;
}

export interface StepLineOptions {
  /** Text before the api, naming the test when the line prints away from it. */
  readonly context?: string;
  /** Printed width the line may take; the label is clipped so the tail stays on the row. */
  readonly maxWidth?: number;
  /** How many `test.step` calls the line is drawn under: it is indented once per one. */
  readonly depth?: number;
}

/** A `test.step` that has not ended. */
const F_RUNNING = '◌';
/** What each `test.step` around a step indents its line by. */
const DEPTH_INDENT = '  ';

/**
 * ` · not replayed: truncated` for a step whose miss no later run ends. Any
 * other miss or hand-off is told by the summary row and the trace page.
 */
function missNotice(pc: Colors, outcome: StepOutcome): string {
  const { cache } = outcome;
  return missesEveryRun(cache) ? `${pc.dim(' · ')}${pc.yellow(`not replayed: ${cache.reason}`)}` : '';
}

/** A step stays open until it has an outcome. */
function stepGlyph(pc: Colors, outcome: StepOutcome | undefined): string {
  if (outcome === undefined) return pc.dim(F_RUNNING);
  return outcome.status === 'passed' ? pc.green(F_CHECK) : pc.red(F_CROSS);
}

/**
 * One listed step: outcome glyph, api, quoted label, then duration, model
 * calls, a truncated recording, and a non-passed status. A `test.step` is
 * its title alone, with nothing after it while it runs.
 */
export function stepLine(pc: Colors, step: Pick<ListedStep, 'api' | 'label' | 'kind' | 'actor' | 'outcome'>, options: StepLineOptions = {}): string {
  const { outcome } = step;
  const glyph = stepGlyph(pc, outcome);
  const titled = step.kind === 'step';
  const call = titled ? '' : `${pc.dim(withActor(step.actor, step.api))} `;
  const head = `${DEPTH_INDENT.repeat(options.depth ?? 0)}${glyph} ${options.context ?? ''}${call}`;
  // A title takes no quotes.
  const chrome = titled ? LABEL_CHROME - 2 : LABEL_CHROME;
  const roomBeside = (tail: string): number | undefined =>
    options.maxWidth === undefined ? undefined : options.maxWidth - visibleWidth(head) - visibleWidth(tail) - chrome;
  let tail = '';
  if (outcome !== undefined) {
    const calls = outcome.modelCalls > 0 ? ` · ${outcome.modelCalls} model call${outcome.modelCalls === 1 ? '' : 's'}` : '';
    const notice = missNotice(pc, outcome);
    const status = outcome.status === 'passed' ? '' : pc.dim(` ${outcome.status}`);
    const tailOf = (shownCalls: string): string => `${pc.dim(`${formatTime(outcome.durationMs)}${shownCalls}`)}${notice}${status}`;
    tail = tailOf(calls);
    // On a narrow row the notice outranks the model calls, which the summary counts.
    if (notice !== '' && (roomBeside(tail) ?? MIN_STEP_LABEL_COLUMNS) < MIN_STEP_LABEL_COLUMNS) tail = tailOf('');
  }
  const room = roomBeside(tail);
  return `${head}${titled ? fitLabel(step.label, room) : quotedLabel(step.label, room)}${tail === '' ? '' : ` ${tail}`}`;
}

/** A waiting test as its `paused` event tells it. */
type Paused = RunEventOf<'paused'>;

/** Where a held step was called from, as `file:line`, or nothing. */
function promptSource(step: Pick<PausedStep, 'source'>): string {
  const { source } = step;
  return source === undefined ? '' : `${bounded(source.file)}:${source.line}`;
}

/** Formats a held step or pause with its call site for a plain text prompt. */
function heldCall(step: Pick<PausedStep, 'api' | 'label' | 'source'>, pause: boolean): string {
  const source = promptSource(step);
  const call = pause ? `${step.api}()` : `${step.api} ${quotedLabel(step.label)}`;
  return source === '' ? call : `${call} (${source})`;
}

/**
 * Formats one row per held step under its test. Labels are clipped so the
 * call site stays on the same row.
 */
export function heldStepRows(pc: Colors, paused: Paused, maxWidth: number): string[] {
  return paused.steps.map((step) => {
    const source = promptSource(step);
    const tail = source === '' ? '' : `  ${pc.dim(source)}`;

    if (paused.reason === 'pause') {
      return `${pc.bold(pc.cyan('⏸ paused'))}  ${pc.dim(`${step.api}()`)}${tail}`;
    }

    const head = `${pc.bold(pc.cyan(`⏸ step ${step.number}`))}  ${pc.dim(step.api)} `;
    const room = maxWidth - visibleWidth(head) - visibleWidth(tail) - LABEL_CHROME;
    return `${head}${quotedLabel(step.label, room)}${tail}`;
  });
}

/** Up to this many keys share a row under the heading; more get a row each. */
const KEYS_ON_ONE_ROW = 3;

/** Formats the heading and keys below the live summary in the style of the watch prompt. */
export function stepPromptRows(pc: Colors, paused: Paused): string[] {
  const label = paused.steps.length === 1 ? 'step' : 'steps';
  const at = paused.reason === 'pause' ? 'screen.pause()' : `${label} ${paused.steps.map(({ number }) => number).join(', ')}`;
  const keys = paused.keys.map(({ key, does }) => `${pc.dim('press')} ${pc.bold(key)} ${pc.dim(`to ${does}`)}`);
  const rows = keys.length > KEYS_ON_ONE_ROW ? keys : [keys.join(`${pc.dim(',')} `)];
  return [pc.dim(`Paused (${paused.attachId}) at ${at}`), ...rows.map((line) => `  ${line}`)];
}

/** A waiting test as one plain line. */
function pausedLine(paused: Paused): string {
  const pause = paused.reason === 'pause';
  const numbers = paused.steps.map(({ number }) => number).join(', ');
  const steps = paused.steps.map((step) => heldCall(step, pause));
  const keys = paused.keys.map(({ key, does }) => `${key} to ${does}`).join(', ');
  const at = pause ? 'in' : `at ${paused.steps.length === 1 ? 'step' : 'steps'} ${numbers} of`;
  return `paused (${paused.attachId}) ${at} ${bounded(paused.titlePath.join(' › '))} [${bounded(paused.target)}]: ` +
    `${steps.join('; ')} · press ${keys}`;
}

/**
 * Prints a waiting test as one line through `write`, for a terminal with no
 * live window: once per wait, and again when its steps or keys change, as
 * after `h`. A wait no keyboard answers prints nothing: the commands that
 * answer it print it themselves.
 */
export function pauseLinePrinter(write: (line: string) => void): (paused: Paused | undefined) => void {
  let printed: string | undefined;
  return (paused) => {
    const line = paused === undefined || paused.keys.length === 0 ? undefined : pausedLine(paused);
    if (line !== undefined && line !== printed) write(line);
    printed = line;
  };
}

/**
 * A held step's prompt as plain lines for a reader with no terminal
 * (`e2e run --step`, or a pause, driven by later commands): the test, the
 * steps waiting with their call sites, the screen they wait on, and the
 * commands that go on. `screen` is undefined if it couldn't be read or the
 * wait ended.
 */
export function stepPromptText(prompt: StepPrompt, screen: string | undefined): string {
  const [first] = prompt.steps;
  const pause = first.step.kind === 'pause';
  const numbers = prompt.steps.map(({ number }) => number).join(', ');
  const at = pause ? 'in' : `before ${prompt.steps.length === 1 ? 'step' : 'steps'} ${numbers} of`;
  const lines = [`Paused (${first.step.attachId}) ${at} ${bounded(first.step.title)} [${bounded(first.step.target)}]:`];
  for (const { step } of prompt.steps) {
    lines.push(`  ${heldCall(step, pause)}`);
  }
  if (screen === undefined) lines.push('Screen: could not be read.');
  else lines.push('Screen:', ...screen.split('\n').map((line) => `  ${bounded(line)}`));

  const next = pause ? 'to resume the test' : `to run ${prompt.steps.length === 1 ? 'it' : 'them'}`;
  let rest = '';

  if (prompt.holdSteps) {
    rest = pause ? 'e2e run --step rest to resume it without holding any more steps, ' : 'e2e run --step rest to run the rest, ';
  }

  lines.push(`Next: e2e run --step next ${next}, ${rest}or e2e run --step stop to end the run.`);
  return `${lines.join('\n')}\n`;
}

/** Recording mismatches under one test, deduplicated across its attempts. */
export function replayNotices(attempts: readonly (readonly StepRecord[])[], configured: ConfiguredModel | undefined): ReplayNotice[] {
  if (configured === undefined) return [];
  const notices = new Map<string, ReplayNotice>();
  for (const steps of attempts) {
    for (const step of steps) {
      if (step.agent !== undefined && step.agent !== configured.agent) continue;
      const source = step.cache?.recordedBy;
      if (source === undefined || step.cache?.replayedActions === 0) continue;
      const label = modelLabel({ provider: source.provider, id: source.model });
      if (label === configured.label) continue;
      const key = JSON.stringify([step.cache?.entry ?? [step.index, step.api, step.label], source.provider, source.model]);
      notices.set(key, { api: step.api, label: step.label, source });
    }
  }
  return [...notices.values()];
}

/** A recording mismatch under its test in the file block. */
export function replayLine(pc: Colors, notice: ReplayNotice): string {
  const label = modelLabel({ provider: notice.source.provider, id: notice.source.model });
  return `${pc.dim(notice.api)} ${quotedLabel(notice.label)} ${pc.dim(`replayed · recorded with ${fitColumns(collapseText(label), MAX_RECORDED_MODEL_COLUMNS)}`)}`;
}

/**
 * `(↑in ↓out)` for one model call, the total when only that is known, or
 * nothing when the provider reported no usage.
 */
function tokenSplit(event: ShownEvent): string {
  if (event.inputTokens !== undefined && event.outputTokens !== undefined) {
    return ` (${F_INPUT}${formatTokens(event.inputTokens)} ${F_OUTPUT}${formatTokens(event.outputTokens)})`;
  }
  return event.count !== undefined && event.count > 0 ? ` (${formatTokens(event.count)} tokens)` : '';
}

/**
 * One model turn or tool call under the current step. A tool call reads as
 * the act it performed when the engine described it, else as the tool name
 * (`tool:` prefixes come from executor tool accounting). A model turn the
 * model reasoned its way through appends an excerpt of that reasoning,
 * clipped to the row: why it acted, not just that it did.
 */
export function eventLine(pc: Colors, event: ShownEvent, options: { maxWidth?: number } = {}): string {
  if (event.kind === 'model') {
    const head = `${F_MODEL} Thinking (${formatTime(event.durationMs)})${tokenSplit(event)}`;
    const reasoning = reasoningExcerpt(event.reasoning, visibleWidth(head), options.maxWidth);
    return pc.dim(reasoning === undefined ? head : `${head} · ${reasoning}`);
  }
  const name = sanitizeText(event.name ?? 'engine').replace(/^tool:/, '');
  const act = event.detail === undefined ? name : sanitizeText(collapseText(event.detail));
  const failed = event.status === 'passed' ? '' : ` ${pc.red(F_CROSS)}`;
  return `${pc.dim(`${F_TOOL} ${truncateUtf8(act, 60)} (${formatTime(event.durationMs)})`)}${failed}`;
}

/**
 * The one-line form of a turn's reasoning for its Thinking row, or undefined
 * when the row has no room worth reading at.
 */
function reasoningExcerpt(reasoning: string | undefined, headWidth: number, maxWidth?: number): string | undefined {
  if (reasoning === undefined) return undefined;
  const room = (maxWidth ?? terminalColumns()) - headWidth - REASONING_SEPARATOR_WIDTH;
  if (room < MIN_REASONING_COLUMNS) return undefined;
  return fitColumns(collapseText(reasoning), room);
}
