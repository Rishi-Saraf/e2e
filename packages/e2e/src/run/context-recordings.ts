/**
 * Each named launch records and replays independently. Recordings settle
 * in test step order, so a check on one client can confirm an action on another.
 */

import { createAgentCacheContext, settleStagedTraces, type AgentCacheContext, type AttemptSettlement, type CacheWrite } from '@e2e-dev/core/lib/cache/context';

/** What keys the attempt's recordings: `createAgentCacheContext`'s options, but for the context's name. */
export type AttemptCacheIdentity = Omit<Parameters<typeof createAgentCacheContext>[0], 'actor'>;

interface HeldCache {
  readonly cache: AgentCacheContext;
  /** Where a step of the context's own record stands in the test's. */
  readonly placed: (stepIndex: number) => number | undefined;
}

export class ContextRecordings {
  readonly primary: AgentCacheContext | undefined;
  private readonly held: HeldCache[] = [];

  /** `identity` is undefined for an attempt whose agent steps neither replay nor record. */
  constructor(private readonly identity: AttemptCacheIdentity | undefined) {
    this.primary = identity === undefined ? undefined : createAgentCacheContext(identity);
  }

  /** Each named launch counts calls independently under its own target identity. */
  cache(target: AttemptCacheIdentity['target'], key: string, placed: HeldCache['placed']): AgentCacheContext | undefined {
    if (this.identity === undefined) return undefined;
    const cache = createAgentCacheContext({ ...this.identity, target, actor: key });
    if (cache !== undefined) this.held.push({ cache, placed });
    return cache;
  }

  /**
   * Settles what every context's agent steps recorded, by how the attempt
   * ended. Returns what became of each recording, by its step's index in the
   * test's record. Call it once the contexts are closed; `settlement` is
   * undefined for an interrupted attempt.
   */
  async settle(settlement: AttemptSettlement | undefined): Promise<ReadonlyMap<number, CacheWrite>> {
    const writes = new Map(this.primary === undefined ? [] : await settleStagedTraces(this.primary, settlement));
    for (const { cache, placed } of this.held) {
      for (const [index, write] of await settleStagedTraces(cache, settlement, placed)) writes.set(index, write);
    }
    return writes;
  }
}
