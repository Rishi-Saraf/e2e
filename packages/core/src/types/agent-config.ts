import type { StepExecutor } from '../agent/executor.ts';
import type { AgentOptions, AgentTool } from '../types.ts';

/** The built-in agent with its options and `Tool` tools, or a custom brain under `executor`. */
export type AgentConfig<Tool = AgentTool> = AgentOptions &
  (
    | {
        executor?: never;
        /**
         * How the acting agent should work, appended to the built-in execution
         * rules: its persona, its caution, what it verifies before it finishes.
         * Only the act loop reads it. The judges behind `assert`, `waitFor`,
         * and `extract` never see it, so nothing here can talk a judge into a
         * verdict.
         */
        system?: string;
        /** Project tools, offered beside the built-in toolset. An `undefined` entry is the tool left out. */
        tools?: Readonly<Record<string, Tool | undefined>>;
      }
    | {
        /**
         * A custom brain `agent.act()` dispatches to instead of the built-in
         * agent. The model, judge, budgets, and context still apply; `system`
         * and `tools` belong to the built-in agent and are rejected here.
         */
        executor: StepExecutor;
        system?: never;
        tools?: never;
      }
  );

/** Named agent configurations. The runner also accepts tools built from its services. */
export type AgentsConfig<Tool = AgentTool> = Readonly<Record<string, AgentConfig<Tool> | undefined>>;
