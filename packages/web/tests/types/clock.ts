/** Compile-time assertions for `context.clock`: Playwright's arguments, a time as a number, string, or Date and ticks as a number or string. */
import type { WebContext } from '../../src/index.ts';

declare const context: WebContext;
void context.clock.install();
void context.clock.install({ time: new Date('2024-02-02T08:00:00') });
void context.clock.install({ time: '2024-02-02T08:00:00' });
void context.clock.pauseAt(Date.now());
void context.clock.runFor('01:30');
void context.clock.fastForward(1000);
void context.clock.setFixedTime(new Date());
void context.clock.setSystemTime('2024-02-02');
void context.clock.resume();

// @ts-expect-error install takes an options object, not the time itself.
void context.clock.install(Date.now());
// @ts-expect-error ticks are a number or a string, not a Date.
void context.clock.runFor(new Date());
// @ts-expect-error pauseAt needs the time to pause at.
void context.clock.pauseAt();
// @ts-expect-error there is no uninstall: the clock ends with the attempt.
void context.clock.uninstall();
