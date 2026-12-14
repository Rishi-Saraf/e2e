/**
 * `context.clock`: controls time (`Date`, `performance`, timers,
 * `requestAnimationFrame`, `requestIdleCallback`) in every tab and frame of
 * a `bidi()` context, with the same API and argument grammar as `@e2e-dev/web`.
 */

import { types } from 'node:util';
import { TestError } from '@e2e-dev/core/engine';
import { localValue } from './evaluation.ts';
import { installPageClock, type PageClockCommand, type PageClockInit } from './in-page/clock.ts';
import type { BidiConnection } from './protocol/connection.ts';
import { isGone } from './errors.ts';

/** A point in time: epoch milliseconds, a string `Date` parses, or a `Date`. */
export type ClockTime = number | string | Date;

/** A span of time: milliseconds, or a `'ss'`, `'mm:ss'`, or `'hh:mm:ss'` string. */
export type ClockTicks = number | string;

/**
 * Controls time in the pages of the context, as `@e2e-dev/web`'s `context.clock`
 * does: `Date`, `performance`, timers, `requestAnimationFrame`, and
 * `requestIdleCallback` in every tab and frame, the ones the app opens
 * included. Survives navigation, `app.close()`/`app.open()`, and `context.storage.clear()`.
 */
export interface BrowserClock {
  install(options?: { time?: ClockTime }): Promise<void>;
  fastForward(ticks: ClockTicks): Promise<void>;
  runFor(ticks: ClockTicks): Promise<void>;
  pauseAt(time: ClockTime): Promise<void>;
  resume(): Promise<void>;
  setFixedTime(time: ClockTime): Promise<void>;
  setSystemTime(time: ClockTime): Promise<void>;
}

/** One resolved clock call. */
export type ClockCall = PageClockCommand;

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  return Array.isArray(value) ? 'an array' : `a ${typeof value}`;
}

/** `pauseAt` to a time before the clock's current time: the test's argument, refused. */
function pausedInThePast(label: string, cause?: unknown): TestError {
  return new TestError('INVALID_ARGUMENT', `${label}: the time is before the clock's current time`, cause === undefined ? undefined : { cause });
}

/** Epoch milliseconds of `time`, or `INVALID_ARGUMENT`. */
export function clockTime(api: string, time: unknown): number {
  const ms = timeValue(time);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes epoch milliseconds, a date string, or a valid Date, got ${describeValue(time)}`);
  }
  return ms;
}

/** Milliseconds of `ticks`, or `INVALID_ARGUMENT`. */
export function clockTicks(api: string, ticks: unknown): number {
  const ms = ticksValue(ticks);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes milliseconds of zero or more, or 'ss', 'mm:ss', or 'hh:mm:ss', got ${describeValue(ticks)}`);
  }
  return ms;
}

function timeValue(time: unknown): number | undefined {
  const parsed = typeof time === 'number' || (typeof time === 'string' && time.trim() !== '')
    ? new Date(time).getTime()
    : types.isDate(time)
      ? time.getTime()
      : Number.NaN;
  if (!Number.isFinite(parsed)) return undefined;
  return typeof time === 'number' ? time : parsed;
}

const TICKS_PATTERN = /^(\d\d:){0,2}\d\d?$/;

function ticksValue(ticks: unknown): number | undefined {
  if (typeof ticks === 'number') return Number.isFinite(ticks) && ticks >= 0 ? ticks : undefined;
  if (typeof ticks !== 'string' || !TICKS_PATTERN.test(ticks)) return undefined;
  const fields = ticks.split(':').map(Number);
  if (fields.some((field) => field >= 60)) return undefined;
  return fields.reduce((seconds, field) => seconds * 60 + field, 0) * 1000;
}

/** The step label of a time argument. */
export function clockTimeLabel(time: unknown): string {
  const ms = timeValue(time);
  return ms === undefined ? '' : new Date(ms).toISOString();
}

/** The step label of a ticks argument. */
export function clockTicksLabel(ticks: unknown): string {
  if (ticksValue(ticks) === undefined) return '';
  return typeof ticks === 'number' ? `${ticks}ms` : String(ticks);
}

/** The step label of `install`. */
export function clockInstallLabel(options: unknown): string {
  if (typeof options !== 'object' || options === null) return '';
  return clockTimeLabel(Reflect.get(options, 'time'));
}

const INSTALL_FN = installPageClock.toString();

/** Static function declaration that ensures the clock is installed and applies one command passed as a BiDi argument. */
const DISPATCH_DECLARATION = `(init, command) => {
  const host = (${INSTALL_FN})(init);
  host.controller.apply(command);
  return host.controller.now();
}`;

/** Preload script source for new documents; embeds only validated literal mode and finite numeric value. */
function preloadFor(init: PageClockInit): string {
  const mode = init.mode === 'paused' ? 'paused' : init.mode === 'fixed' ? 'fixed' : 'running';
  const value = Number.isFinite(init.value) ? init.value : 0;
  return `() => { (${INSTALL_FN})({ mode: '${mode}', value: ${String(value)} }); }`;
}

/**
 * Tracks one context's fake clock state across tabs, frames, navigations,
 * `app.close()`/`app.open()`, and `context.storage.clear()`.
 */
export class ContextClock {
  private installed = false;
  private mode: 'running' | 'paused' | 'fixed' = 'running';
  private wallBase = 0;
  private realAnchor = 0;
  private preloadId: string | undefined;

  /** Whether `install` (or any other clock method) has enabled the fake clock on this context. */
  get active(): boolean {
    return this.installed;
  }

  /** Current wall time of the fake clock, or undefined before installation. */
  now(): number | undefined {
    if (!this.installed) return undefined;
    if (this.mode === 'paused' || this.mode === 'fixed') return this.wallBase;
    return this.wallBase + (Date.now() - this.realAnchor);
  }

  /** Initializer that puts a freshly loaded document at the clock's current state. */
  currentInit(): PageClockInit {
    if (this.mode === 'paused') return { mode: 'paused', value: this.wallBase };
    if (this.mode === 'fixed') return { mode: 'fixed', value: this.wallBase };
    return { mode: 'running', value: this.wallBase - this.realAnchor };
  }

  /** Installs the clock preload script on a newly created user context when the clock is active. */
  async installOnUserContext(connection: BidiConnection, userContext: string): Promise<void> {
    this.preloadId = undefined;
    if (!this.installed) return;
    const { script } = await connection.send('script.addPreloadScript', {
      functionDeclaration: preloadFor(this.currentInit()),
      userContexts: [userContext],
    });
    this.preloadId = script;
  }

  /**
   * Applies one clock call to every open browsing context (tabs and frames)
   * and refreshes the user context's preload script so subsequent navigations
   * and popups inherit the updated state.
   */
  async apply(
    connection: BidiConnection,
    userContext: string,
    contexts: readonly string[],
    call: ClockCall,
    label: string,
  ): Promise<void> {
    if (call.method === 'pauseAt') {
      const current = this.now();
      if (current !== undefined && call.ms < current) throw pausedInThePast(label);
    }

    // Any method before `install` implicitly installs at Unix epoch 0, matching Playwright's clock.
    const initBefore: PageClockInit = this.installed
      ? this.currentInit()
      : call.method === 'install'
        ? { mode: 'running', value: call.ms - Date.now() }
        : { mode: 'running', value: -Date.now() };

    if (!this.installed) {
      this.installed = true;
      this.mode = 'running';
      this.realAnchor = Date.now();
      this.wallBase = call.method === 'install' ? call.ms : 0;
    }

    // Apply on every open document (tabs and frames).
    let observedNow: number | undefined;
    for (const context of contexts) {
      let answer;
      try {
        answer = await connection.send('script.callFunction', {
          functionDeclaration: DISPATCH_DECLARATION,
          target: { context },
          arguments: [
            localValue({ mode: initBefore.mode, value: initBefore.value }),
            localValue(call.method === 'resume' ? { method: 'resume' } : { method: call.method, ms: call.ms }),
          ],
          awaitPromise: false,
          resultOwnership: 'none',
        });
      } catch (cause) {
        if (isGone(cause)) continue;
        throw cause;
      }
      if (answer.type === 'exception') {
        const text = answer.exceptionDetails.text;
        if (call.method === 'pauseAt' && text.includes('Cannot fast-forward to the past')) {
          throw pausedInThePast(label);
        }
        throw new TestError('EVALUATE_FAILED', `${label}: a page timer threw: ${text}`);
      }
      if (answer.result.type === 'number' && typeof answer.result.value === 'number') {
        observedNow ??= answer.result.value;
      }
    }

    // Advance host-tracked clock state so future documents match.
    this.advanceHostState(call, observedNow);

    // Replace preload script so newly loaded documents start at the updated clock state.
    const previous = this.preloadId;
    const { script } = await connection.send('script.addPreloadScript', {
      functionDeclaration: preloadFor(this.currentInit()),
      userContexts: [userContext],
    });
    this.preloadId = script;
    if (previous !== undefined) {
      await connection.send('script.removePreloadScript', { script: previous }).catch(() => undefined);
    }
  }

  private advanceHostState(call: ClockCall, observedNow: number | undefined): void {
    const now = Date.now();
    switch (call.method) {
      case 'install':
        this.mode = 'running';
        this.wallBase = call.ms;
        this.realAnchor = now;
        break;
      case 'pauseAt':
        this.mode = 'paused';
        this.wallBase = call.ms;
        this.realAnchor = now;
        break;
      case 'resume':
        if (this.mode === 'paused') {
          this.mode = 'running';
          this.realAnchor = now;
        }
        break;
      case 'setFixedTime':
        this.mode = 'fixed';
        this.wallBase = call.ms;
        this.realAnchor = now;
        break;
      case 'setSystemTime':
        this.wallBase = call.ms;
        this.realAnchor = now;
        break;
      case 'runFor':
      case 'fastForward':
        if (this.mode !== 'fixed') {
          this.wallBase = observedNow ?? (this.mode === 'paused' ? this.wallBase + call.ms : this.wallBase + (now - this.realAnchor) + call.ms);
        }
        this.realAnchor = now;
        break;
    }
  }
}
