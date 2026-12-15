/**
 * Shared steps of the engine tests: a fake clock, a promise a test releases,
 * the agent's TV remote tool, and reads of an observation's tree.
 */

import { vi } from 'vitest';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { tvTools } from '../../src/tools.ts';
import { operation, type Harness } from './harness.ts';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Fakes the clock and moves it to each pending timer as soon as the test awaits, so a retry backoff or a transition budget costs no wall time. */
export function autoAdvanceTimers(): void {
  vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setTimerTickMode('nextTimerAsync');
}

/** A promise the test releases after observing a lifecycle event. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** One `tv_remote` call, as the agent makes it. */
export function remoteTool(h: Harness, key: string): Promise<unknown> {
  const execute = tvTools(h.engine).tv_remote!.tool.execute as (input: unknown, options: object) => Promise<unknown>;
  return execute({ key }, { toolCallId: 'c1', messages: [] });
}

/** The observed node with this name, from a fresh observation. */
export async function observed(h: Harness, name: string): Promise<SemanticNode> {
  const snapshot = await h.handle.observe!({}, operation());
  return named(snapshot.root, name);
}

export function named(root: SemanticNode, name: string): SemanticNode {
  const found = [...walk(root)].find((node) => node.name === name);
  if (found === undefined) throw new Error(`no node named ${name}`);
  return found;
}

/** A whole-id test-id query, as `screen.getByTestId(value)` builds it. */
export function testIdQuery(value: string): LocatorExpression {
  return { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } };
}

/** Every node under the root, the root excluded: the device's own tree. */
export function* walk(root: SemanticNode): Generator<SemanticNode> {
  for (const node of root.children ?? []) {
    yield node;
    yield* walk(node);
  }
}

/** The screen root of an observation, `perform(root, swipe)` being the viewport swipe. */
export async function screenRootOf(h: Harness): Promise<SemanticNode> {
  return (await h.handle.observe!({}, operation())).root;
}
