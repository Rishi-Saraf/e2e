import { afterEach, describe, expect, it } from 'vitest';
import { DriverFailure, type RawWindow } from '../../src/driver.ts';
import { describeLastRead, handOffClause, secondCopyClause } from '../../src/launch-report.ts';
import { killSpawned, standIn } from '../helpers/fake-driver.ts';

afterEach(killSpawned);

const failure = (code: string, message: string, details?: Record<string, unknown>): DriverFailure =>
  new DriverFailure({ code, message, ...(details === undefined ? {} : { details }) });

const window = (id: string, extra: Partial<RawWindow> = {}): RawWindow => ({ id, pid: 1, ...extra }) as RawWindow;

describe('describeLastRead', () => {
  it('says no read finished when the wait has none to describe', () => {
    expect(describeLastRead(undefined)).toBe('no read of its windows finished');
    expect(describeLastRead(undefined, true)).toBe('no read of its windows finished');
  });

  it('names the read as the last one that finished when a later read was cut off', () => {
    const read = { windows: [window('w-1', { accessible: false })], candidates: 0, failures: [] };
    expect(describeLastRead(read)).toBe('the last read listed 1 window, 1 unreadable');
    expect(describeLastRead(read, true)).toBe('the last read that finished listed 1 window, 1 unreadable');
    const failed = failure('APP_NOT_FOUND', 'no app has that process id.');
    expect(describeLastRead(failed)).toBe('the last read failed with APP_NOT_FOUND (no app has that process id)');
    expect(describeLastRead(failed, true)).toBe('the last read that finished failed with APP_NOT_FOUND (no app has that process id)');
  });

  it('counts each unreadable window once and reports the failure of the last one', () => {
    const read = {
      windows: [window('w-1'), window('w-2'), window('w-3', { accessible: false })],
      candidates: 2,
      failures: [failure('WINDOW_NOT_FOUND', 'window w-1 has no accessibility element.'), failure('APP_UNRESPONSIVE', 'window w-2 did not answer.')],
    };
    expect(describeLastRead(read)).toBe('the last read listed 3 windows, 3 unreadable; the last read failed with APP_UNRESPONSIVE (window w-2 did not answer)');
  });

  it('counts the system dialogs among the windows', () => {
    const one = { windows: [window('w-1', { accessible: false }), window('w-siri', { system: true })], candidates: 0, failures: [] };
    expect(describeLastRead(one)).toBe('the last read listed 2 windows, 1 unreadable, 1 a system dialog');
    const two = { ...one, windows: [...one.windows, window('w-orb', { system: true })] };
    expect(describeLastRead(two)).toBe('the last read listed 3 windows, 1 unreadable, 2 system dialogs');
  });
});

describe('handOffClause', () => {
  it('names one running copy, and several as several', () => {
    const [first, second] = [standIn(), standIn()];
    const one = handOffClause(': ', [first]);
    expect(one).toMatch(new RegExp(`^: a copy of it was already running \\(process ${first}\\)`));
    expect(one).toContain('desktop({ attach: true })');
    expect(handOffClause('; ', [first, second])).toMatch(new RegExp(`^; copies of it were already running \\(processes ${first}, ${second}\\)`));
    expect(handOffClause(': ', [])).toBe('');
  });

  it('tells a target with launch arguments or openFiles to drop them before attaching', () => {
    expect(handOffClause(': ', [standIn()], true)).toMatch(/remove the target's launchArguments.*drive it with desktop\(\{ attach: true \}\)/);
    expect(handOffClause(': ', [standIn()], false, true)).toMatch(/remove the target's openFiles.*drive it with desktop\(\{ attach: true \}\)/);
    expect(handOffClause(': ', [standIn()], true, true)).toMatch(/remove the target's launchArguments and openFiles.*drive it with desktop\(\{ attach: true \}\)/);
    const windows = handOffClause(': ', [standIn()], true, true, false);
    expect(windows).toContain('quit the running copy first: otherwise the engine drives only a copy it launched');
    expect(windows).not.toContain('desktop({ attach: true })');
  });
});

describe('secondCopyClause', () => {
  it('names the copy that runs and says to attach to it, and nothing once none runs', () => {
    const [first, second] = [standIn(), standIn()];
    const one = secondCopyClause('; ', [first], false);
    expect(one).toMatch(new RegExp(`^; a copy of it is already running \\(process ${first}\\)`));
    expect(one).toContain('desktop({ attach: true })');
    expect(one).not.toContain('launchArguments');
    expect(secondCopyClause('; ', [first, second], false)).toMatch(new RegExp(`^; copies of it are already running \\(processes ${first}, ${second}\\)`));
    expect(secondCopyClause('; ', [], false)).toBe('');
  });

  it('tells a target with launch arguments to drop them, since attaching gives a running copy none', () => {
    expect(secondCopyClause('; ', [standIn()], true)).toMatch(/remove the target's launchArguments.*desktop\(\{ attach: true \}\)/);
    expect(secondCopyClause('; ', [standIn()], false, true)).toMatch(/remove the target's openFiles.*desktop\(\{ attach: true \}\)/);
    expect(secondCopyClause('; ', [standIn()], true, true)).toMatch(/remove the target's launchArguments and openFiles.*desktop\(\{ attach: true \}\)/);
  });
});

describe('DriverFailure.runningBefore', () => {
  it('keeps the process ids of a failure and drops anything else', () => {
    expect(failure('TIMEOUT', 'unclaimed', { running_before: [3, '4', null, 5] }).runningBefore).toEqual([3, 5]);
    expect(failure('TIMEOUT', 'unclaimed', { running_before: 'none' }).runningBefore).toEqual([]);
    expect(failure('TIMEOUT', 'unclaimed').runningBefore).toEqual([]);
  });
});
