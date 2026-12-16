import type { DriverFailure, RawWindow } from './driver.ts';
import { alive } from './launch-ownership.ts';
import type { ProjectedScreen } from './nodes.ts';

/** What one read of the app's windows came to: the windows it listed, and what reading them gave. */
export interface WindowsRead {
  readonly windows: readonly RawWindow[];
  /** How many of the listed windows the read was asked for. */
  readonly candidates: number;
  /** The failure of each window accessibility had no element for. */
  readonly failures: readonly DriverFailure[];
  /** The first window that could be read; undefined when none could, or none was asked for. */
  readonly screen?: ProjectedScreen;
}

/**
 * One clause, for the error of an app whose window never became readable,
 * on the newest read of the launch wait that finished: what it listed and
 * could not read, or the failure of a read that listed nothing. `cutOff`
 * says a later read ran out of time, so the one described is not the last
 * one made. Undefined is a wait none of whose reads finished.
 */
export function describeLastRead(read: WindowsRead | DriverFailure | undefined, cutOff = false): string {
  if (read === undefined) return 'no read of its windows finished';
  const subject = cutOff ? 'the last read that finished' : 'the last read';
  const failed = (failure: DriverFailure, by = 'the last read'): string => `${by} failed with ${failure.code} (${failure.message.replace(/\.$/, '')})`;
  if (read instanceof Error) return failed(read, subject);
  const listed = read.windows.length;
  const unreadable = read.windows.filter((window) => window.accessible === false).length + read.failures.length;
  const rootless = read.screen?.rootUnread === true ? ', 1 whose root element did not answer' : '';
  const dialogs = read.windows.filter((window) => window.system === true).length;
  const system = dialogs === 0 ? '' : `, ${dialogs === 1 ? '1 a system dialog' : `${dialogs} system dialogs`}`;
  const failure = read.failures.at(-1);
  return `${subject} listed ${listed} ${listed === 1 ? 'window' : 'windows'}, ${unreadable} unreadable${rootless}${system}${failure === undefined ? '' : `; ${failed(failure)}`}`;
}

/** What a target must drop before `desktop({ attach: true })` can attach to a running copy, before `verb`. */
function attachAction(launchArguments: boolean, openFiles: boolean, verb: string): string {
  if (launchArguments && openFiles) {
    return `remove the target's launchArguments and openFiles, which desktop({ attach: true }) does not pass to a running copy, and ${verb}`;
  }
  if (launchArguments) {
    return `remove the target's launchArguments, which no running copy can be given, and ${verb}`;
  }
  if (openFiles) {
    return `remove the target's openFiles, which desktop({ attach: true }) does not open in a running copy, and ${verb}`;
  }
  return verb;
}

/**
 * What a copy that ran before the launch may explain, and what to do about
 * it, after `lead`; empty when none of `before` still runs. Only the app
 * knows whether it runs one copy at a time, so that stays a condition: the
 * copy may be one another run launched. Attaching gives the running copy no
 * launch arguments and opens no `openFiles` in it, so a target that declares
 * either is told to drop them first.
 */
export function handOffClause(lead: string, before: readonly number[], launchArguments = false, openFiles = false, attachable = true): string {
  const copies = before.filter(alive);
  if (copies.length === 0) return '';
  const one = copies.length === 1;
  const running = one ? `a copy of it was already running (process ${copies[0]})` : `copies of it were already running (processes ${copies.join(', ')})`;
  const attach = attachable ? `, or ${attachAction(launchArguments, openFiles, `drive ${one ? 'it' : 'one'}`)} with desktop({ attach: true })` : '';
  return `${lead}${running}, and an app that runs one copy at a time hands the launch to ${one ? 'that copy' : 'a running copy'} and exits. If this app does, quit the running ${one ? 'copy' : 'copies'} first${attach}: otherwise the engine drives only a copy it launched`;
}

/**
 * What a copy that ran before a launch `open` refused may explain, after
 * `lead`; empty when none of `before` still runs. An app that always runs,
 * such as Finder, refuses a second copy (`Launchd job spawn failed`), and
 * only attaching reaches the one that runs. The refusal has other causes,
 * so that stays a condition. Attaching gives the running copy no launch
 * arguments and opens no `openFiles` in it, so a target that declares either
 * is told to drop them first.
 */
export function secondCopyClause(lead: string, before: readonly number[], launchArguments: boolean, openFiles = false): string {
  const copies = before.filter(alive);
  if (copies.length === 0) return '';
  const one = copies.length === 1;
  const running = one ? `a copy of it is already running (process ${copies[0]})` : `copies of it are already running (processes ${copies.join(', ')})`;
  const attach = attachAction(launchArguments, openFiles, 'work');
  return `${lead}${running}, and an app that always runs, such as Finder, starts no second copy. If this app does, ${attach} in the running ${one ? 'copy' : 'one'} from an e2e mcp session with desktop({ attach: true })`;
}
