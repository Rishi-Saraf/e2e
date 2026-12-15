import type { StepExecutorContext } from 'e2e';
import { AgentError, isAgentError } from 'e2e/agent';
import type { Experimental_DecisionState } from 'ai';
import {
  experimental_decide,
  Experimental_DecisionRefusalError,
  InvalidArgumentError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  TypeValidationError,
} from 'ai';
import { missingKey } from './api-key.ts';
import { recorded } from './budget.ts';
import type { DecisionRequest } from './questions.ts';
import type { DecisionExecutorOptions, DecisionFilterOptions } from './types.ts';
/** Transport retries per decide call. */
const MAX_RETRIES = 3;
type DecideResult = Awaited<ReturnType<typeof experimental_decide>>;
/** One call's boolean answers and what it spent. */
export interface BooleanAnswers {
  /** Each answer's probability of true, by question id; undefined where the model gave none. */
  readonly probabilities: Readonly<Record<string, number | undefined>>;
  readonly usage: DecideResult['usage'];
  readonly providerMetadata: DecideResult['providerMetadata'];
}
/** Asks `questions`, instructions by id, as boolean questions in one decide call against `state`, for the test filter. */
export async function decideBooleans(
  { model, providerOptions }: DecisionFilterOptions,
  state: Experimental_DecisionState,
  questions: Readonly<Record<string, string>>,
  abortSignal: AbortSignal,
): Promise<BooleanAnswers> {
  const { answers, usage, providerMetadata } = await experimental_decide({
    model,
    state,
    questions: Object.fromEntries(Object.entries(questions).map(([id, instructions]) => [id, { type: 'boolean' as const, instructions }])),
    ...(providerOptions === undefined ? {} : { providerOptions }),
    maxRetries: MAX_RETRIES,
    abortSignal,
  });
  return { probabilities: Object.fromEntries(Object.keys(questions).map((id) => [id, answers[id]?.probability])), usage, providerMetadata };
}
/**
 * A choice carries the selected option and its probability. A score carries
 * the probability-weighted level and the mass within half a level of it.
 */
type Selection = ({ readonly choice: string; readonly score?: never } | { readonly score: number; readonly choice?: never }) & {
  readonly probability: number;
};
/** One answer with the provider's confidence. */
export type Decision = Selection & { readonly confidence: number };
/** One answer as the SDK returns it, before validation. */
interface RawAnswer {
  readonly type: string;
  readonly choice?: string;
  readonly score?: number;
  readonly probabilities?: Record<string, number>;
}
/**
 * Makes one decide call under the step budget and returns the answers.
 * This is the only file that touches the SDK decide API, so a rename
 * there stays a one-file change.
 */
export async function decide(
  ctx: StepExecutorContext,
  model: DecisionExecutorOptions['model'],
  request: DecisionRequest,
  providerOptions?: DecisionExecutorOptions['providerOptions'],
): Promise<Record<string, Decision>> {
  const screenshot = request.screenshot;
  // The screenshot rides beside the JSON state as a file part; a text-only provider rejects it before the request.
  const state: Experimental_DecisionState =
    screenshot === undefined
      ? request.state
      : [{ type: 'json', value: request.state }, { type: 'file', mediaType: screenshot.mediaType, data: screenshot.data }];
  let answers: Record<string, RawAnswer>;
  let providerMetadata: Record<string, Record<string, unknown>> | undefined;
  try {
    ({ answers, providerMetadata } = await recorded(ctx, model, async () => {
      const result = await experimental_decide({
        model,
        state,
        questions: request.questions,
        ...(providerOptions === undefined ? {} : { providerOptions }),
        // Transport retries for a rate limit or a 5xx, as the runner's own adapter has; a bad answer never retries.
        maxRetries: MAX_RETRIES,
        abortSignal: ctx.signal,
      });
      return {
        value: {
          answers: result.answers as Record<string, RawAnswer>,
          providerMetadata: result.providerMetadata as Record<string, Record<string, unknown>> | undefined,
        },
        usage: result.usage,
        modelId: result.response.modelId,
      };
    }));
  } catch (error) {
    throw decideError(error, ctx.signal);
  }
  const decisions: Record<string, Decision> = {};
  for (const [id, answer] of Object.entries(answers)) {
    decisions[id] = { ...selected(answer), confidence: reportedConfidence(providerMetadata, id) };
  }
  return decisions;
}
/**
 * The choice or score and its probability. A gateway fallback can return
 * an answer without a distribution. Treat it as committed with probability 1.
 */
function selected(answer: RawAnswer | undefined): Selection {
  if (answer === undefined || (answer.type !== 'choice' && answer.type !== 'score')) {
    throw new AgentError('MODEL_OUTPUT_INVALID', 'The decision model returned no choice or score answer.');
  }
  if (answer.type === 'score') {
    const score = answer.score;
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new AgentError('MODEL_OUTPUT_INVALID', 'The decision model returned a score answer without a score.');
    }
    if (answer.probabilities === undefined) return { probability: 1, score };
    let nearby = 0;
    for (const [level, probability] of Object.entries(answer.probabilities)) {
      if (Math.abs(Number(level) - score) <= 0.5) nearby += probability;
    }
    return { probability: Math.min(1, nearby), score };
  }
  const choice = answer.choice ?? '';
  if (answer.probabilities === undefined) return { choice, probability: 1 };
  const probability = answer.probabilities[choice] ?? 0;
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new AgentError('MODEL_OUTPUT_INVALID', 'The decision model returned a probability outside [0, 1].');
  }
  return { choice, probability };
}
/** Provider-reported confidence for one question, or 0 when absent. */
function reportedConfidence(metadata: Record<string, Record<string, unknown>> | undefined, id: string): number {
  for (const section of Object.values(metadata ?? {})) {
    const confidence = section['confidence'];
    if (confidence !== null && typeof confidence === 'object' && !Array.isArray(confidence)) {
      const value = (confidence as Record<string, unknown>)[id];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  }
  return 0;
}
/** Maps SDK failures onto the runner error codes without echoing provider text. */
function decideError(error: unknown, signal: AbortSignal): unknown {
  signal.throwIfAborted();
  if (isAgentError(error)) return error;
  if (LoadAPIKeyError.isInstance(error)) return missingKey('decision', error);
  if (InvalidArgumentError.isInstance(error)) return error;
  const refusedIds = refused(error);
  if (refusedIds !== undefined) {
    const which = refusedIds.length === 0 ? 'a question' : refusedIds.map((id) => JSON.stringify(id)).join(', ');
    return new AgentError('MODEL_OUTPUT_INVALID', `The decision model refused to answer ${which}.`);
  }
  if (InvalidResponseDataError.isInstance(error) || TypeValidationError.isInstance(error) || JSONParseError.isInstance(error)) {
    return new AgentError('MODEL_OUTPUT_INVALID', 'The decision model returned an invalid answer.');
  }
  return new AgentError('MODEL_PROVIDER_FAILED', 'The decision model call failed.');
}
/**
 * The question ids the decision model refused, or undefined when the error
 * is no refusal. The SDK throws its own refusal error naming them; a
 * provider that reports the refusal as an answer of the wrong type is read
 * from the rejected answers.
 */
function refused(error: unknown): readonly string[] | undefined {
  if (Experimental_DecisionRefusalError.isInstance(error)) return error.questionIds;
  if (!InvalidResponseDataError.isInstance(error)) return undefined;
  const answers = error.data;
  if (typeof answers !== 'object' || answers === null) return undefined;
  const ids = Object.entries(answers as Record<string, unknown>)
    .filter(([, answer]) => typeof answer === 'object' && answer !== null && (answer as { type?: unknown }).type === 'refusal')
    .map(([id]) => id);
  return ids.length === 0 ? undefined : ids;
}
