import { writeScreenshot } from '../run/artifacts.ts';
import { ActionDispatcher, type ActionDispatcherOptions, type ToolReplay } from './action-dispatcher.ts';
import type { ExecutorBudgets, StepExecutorContext } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import { tokenUpperBound } from './model/adapter.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { ObservationFeed, type ObservationFeedOptions } from './observation-feed.ts';
import { OperationQueue } from '../internal/operation-queue.ts';
import { StepAccounting, type StepAccountingOptions } from './step-accounting.ts';

type StepExecutionOptions = {
  readonly accounting: StepAccountingOptions;
  readonly observation: Omit<ObservationFeedOptions, 'instructionBytes'>;
  readonly actions: ActionDispatcherOptions;
};

export type StepExecutionBindings = Pick<StepExecutorContext, 'budgets' | 'observe' | 'actions' | 'attachScreenshot'>;

/** How a step runs a project tool: the dispatcher's `runTool`. */
type ToolRunner = <T>(call: Parameters<ActionDispatcher['runTool']>[0], body: () => Promise<T>) => Promise<T>;

/**
 * The tool runner behind each step's budgets. The public `runTool` takes no
 * input, so an executor's contract stays as it was; the built-in agent's
 * project tools hand the input replay needs through `runProjectTool`.
 * Kept on the budgets, so project tools from another installed copy find it.
 */
const toolRunners = realmSlot<ToolRunner>('e2e.tool-runner.v1');

/**
 * Runs a project tool through `budgets.runTool`. A read-only one a trace
 * replay may run again (`replayCheck`) hands over its `replay`: its input
 * and the check that the replay can feed that input back through the tool's
 * schema, which runs only while the step records. Budgets no step built
 * run the call without it, which records a replay-ending gap.
 */
export function runProjectTool<T>(
  budgets: Pick<ExecutorBudgets, 'runTool'>,
  call: { readonly name: string; readonly mutates: boolean; readonly replay?: ToolReplay },
  body: () => Promise<T>,
): Promise<T> {
  const runTool = toolRunners.get(budgets);
  const { name, mutates, replay } = call;
  return runTool === undefined || replay === undefined ? budgets.runTool({ name, mutates }, body) : runTool({ name, mutates, replay }, body);
}

/**
 * Records a call of a tool an executor added to its own loop as a gap. The
 * loop calls it as the tool starts, before anything it returns or throws,
 * since an async iterable must reach the AI SDK as the tool returned it.
 * Kept on the budgets, so a loop from another installed copy finds it.
 */
export const toolGaps = realmSlot<(name: string) => void>('e2e.tool-gap.v1');

export type StepExecution = {
  accounting: StepAccounting;
  feed: ObservationFeed;
  bindings: StepExecutionBindings;
  /** Records the read-only tool calls still queued as the step ends (`ActionDispatcher.cutToolCalls`). */
  cutToolCalls: () => void;
};

/** Builds the step machinery and the executor context methods it backs. */
export function createStepExecution(runtime: AgentContext, options: StepExecutionOptions): StepExecution {
  const accounting = new StepAccounting(runtime, options.accounting);
  // One queue for observations and actions alike: call order is what keeps
  // a batched turn from resolving two targets against one stale screen.
  const queue = new OperationQueue();
  const feed = new ObservationFeed(runtime, accounting, queue, {
    ...options.observation,
    // The opening message carries the params beside the instruction, and
    // every turn resends it; a judgment counts them the same way (`Invocation`).
    instructionBytes:
      tokenUpperBound(options.actions.instruction) +
      (options.actions.params === undefined ? 0 : tokenUpperBound(JSON.stringify(options.actions.params))),
  });
  const dispatcher = new ActionDispatcher(runtime, accounting, feed, queue, options.actions);
  const runTool: ToolRunner = (call, body) => dispatcher.runTool(call, body);
  const bindings: StepExecutionBindings = {
    budgets: {
      maxActions: accounting.maxActions,
      maxModelCalls: accounting.maxModelCalls,
      actionsUsed: () => accounting.metrics.actionSteps,
      remainingMs: () => accounting.remainingMs(),
      recordModelCall: (usage) => accounting.recordModelCall(usage),
      runTool: (call, body) => runTool({ name: call.name, mutates: call.mutates }, body),
    },
    observe: (observeOptions) => feed.observe(observeOptions),
    actions: dispatcher.actions,
    attachScreenshot: async (pixels, label) => {
      const name = await writeScreenshot(runtime.artifacts.dir, label, pixels.data);
      const id = runtime.artifacts.register('screenshot', name);
      runtime.steps.attachArtifact(id);
      return id;
    },
  };
  toolRunners.set(bindings.budgets, runTool);
  toolGaps.set(bindings.budgets, (name) => {
    if (!accounting.replayingTrace) options.actions.trace()?.recordGap(name);
  });
  return { accounting, feed, bindings, cutToolCalls: () => dispatcher.cutToolCalls() };
}
