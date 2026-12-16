import { isRetryMode, pairRecording, type RecordingKind } from './recording-modes.ts';
import type { TargetSelection } from '../collect/select.ts';

/**
 * The plan-time notices about what the run asked for and will not capture:
 * one per kind when tests that would capture it run under a retry mode with
 * no retries, so no attempt of theirs does. Whether a handle records video
 * is known only once it opens, so a video a handle cannot record is skipped
 * then, or refused when a target or test set it. `explore` is a run of one
 * attempt no config can retry, so its notice says to pass the flag instead
 * of setting retries.
 */
export function recordingNotices(
  perTarget: readonly TargetSelection[],
  options: { readonly explore?: boolean } = {},
): string[] {
  const trace = retryOnlyNotice('trace', perTarget, options.explore === true);
  const video = retryOnlyNotice('video', perTarget, options.explore === true);
  return [...(trace === undefined ? [] : [trace]), ...(video === undefined ? [] : [video])];
}

/**
 * The notice for one kind when tests run under a retry mode with
 * `retries: 0`: no attempt of theirs captures one. Undefined when no such
 * test runs.
 */
function retryOnlyNotice(
  kind: RecordingKind,
  perTarget: readonly TargetSelection[],
  explore: boolean,
): string | undefined {
  const modes = new Set<string>();
  let uncaptured = 0;
  for (const { pairs } of perTarget) {
    for (const pair of pairs) {
      const { mode } = pairRecording(pair, kind);
      if (pair.disposition !== 'run' || !isRetryMode(mode) || pair.options.retries > 0) continue;
      modes.add(`'${mode}'`);
      uncaptured += 1;
    }
  }
  if (uncaptured === 0) return undefined;
  const plural = kind === 'trace' ? 'traces' : 'videos';
  const asked = `${kind}: ${[...modes].join(' and ')} records retries only`;
  if (explore) return `${asked}, and explore runs its goal once, so no ${plural} will be recorded; pass --${kind} on`;
  const tests = uncaptured === 1 ? 'test runs' : 'tests run';
  return `${asked}, and ${uncaptured} ${tests} with retries: 0, so no ${plural} will be recorded for ${uncaptured === 1 ? 'it' : 'them'}; set retries, or ${kind}: 'on'`;
}
