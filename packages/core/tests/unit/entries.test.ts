import { describe, expect, it } from 'vitest';
import * as core from '../../src/core/index.ts';
import * as agent from '../../src/core/agent.ts';

describe('@e2e-dev/core entries', () => {
  it('export the launch surface, and nothing of the test runner', () => {
    expect(Object.keys(core).toSorted()).toEqual(['ConfigurationError', 'isE2EError', 'launch', 'prepare', 'secrets']);
  });

  it('export the tools and executors without a separate agent constructor', () => {
    expect(Object.keys(agent)).not.toContain('createAgent');
    expect(agent.defineExecutor).toBeTypeOf('function');
    expect(agent.builtInAgent).toBeTypeOf('function');
    expect(Object.keys(agent)).toContain('defineTool');
    expect(Object.keys(agent)).not.toContain('test');
  });
});
