import type { Report1Document } from './build.ts';

/**
 * The load warnings a report carries: the run's own, or on a merged report
 * each shard's, prefixed with its index.
 */
export function systemLoadWarnings(run: Pick<Report1Document['run'], 'systemLoad' | 'merge'>): string[] {
  const own = run.systemLoad?.warning === undefined ? [] : [run.systemLoad.warning];
  const shards = (run.merge?.shards ?? []).flatMap(({ index, systemLoad }) =>
    systemLoad?.warning === undefined ? [] : [`shard ${index}: ${systemLoad.warning}`],
  );
  return [...own, ...shards];
}
