import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { clockTicks, clockTime, ContextClock } from '../../src/clock.ts';
import { installPageClock, type BidiClockHost, type PageClockInit } from '../../src/in-page/clock.ts';
import { fakeBrowser } from './support/fake-browser.ts';

function runInRealm(init: PageClockInit): { realm: Record<string, unknown>; host: BidiClockHost } {
  const realm: Record<string, unknown> = {
    Date,
    performance: { now: () => 100 },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(16), 16),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  };
  realm['globalThis'] = realm;
  const ctx = vm.createContext(realm);
  const host = vm.runInContext(`(${installPageClock.toString()})(${JSON.stringify(init)})`, ctx) as BidiClockHost;
  return { realm, host };
}

describe('context.clock helpers', () => {
  it('parses times and ticks and rejects invalid inputs', () => {
    expect(clockTime('test', '2024-02-02T08:00:00Z')).toBe(Date.parse('2024-02-02T08:00:00Z'));
    expect(clockTime('test', new Date('2024-02-02T08:00:00Z'))).toBe(Date.parse('2024-02-02T08:00:00Z'));
    expect(() => clockTime('test', '')).toThrow(/INVALID_ARGUMENT|takes epoch milliseconds/);
    expect(clockTicks('test', 3000)).toBe(3000);
    expect(clockTicks('test', '00:07')).toBe(7000);
    expect(clockTicks('test', '30:00')).toBe(1_800_000);
    expect(clockTicks('test', '01:02:03')).toBe(3_723_000);
    expect(() => clockTicks('test', -1)).toThrow();
    expect(() => clockTicks('test', '00:60')).toThrow();
  });
});

describe('installPageClock', () => {
  it('controls Date, setTimeout, setInterval, and requestAnimationFrame when paused', () => {
    const start = Date.parse('2024-02-02T09:00:00Z');
    const { realm, host } = runInRealm({ mode: 'paused', value: start });
    const FakeDate = realm['Date'] as DateConstructor;
    expect(FakeDate.now()).toBe(start);
    expect(new FakeDate().toISOString()).toBe('2024-02-02T09:00:00.000Z');
    expect(new FakeDate() instanceof Date).toBe(true);

    const events: string[] = [];
    (realm['setTimeout'] as typeof setTimeout)(() => events.push(`t:${FakeDate.now() - start}`), 1000);
    const intervalId = (realm['setInterval'] as typeof setInterval)(() => events.push(`i:${FakeDate.now() - start}`), 1000);
    (realm['requestAnimationFrame'] as typeof requestAnimationFrame)(() => events.push('raf'));

    host.controller.apply({ method: 'runFor', ms: 3000 });
    expect(events).toEqual(['raf', 't:1000', 'i:1000', 'i:2000', 'i:3000']);
    expect(FakeDate.now()).toBe(start + 3000);

    // fastForward fires each interval at most once.
    events.length = 0;
    host.controller.apply({ method: 'fastForward', ms: 5000 });
    expect(events).toEqual(['i:4000']);
    expect(FakeDate.now()).toBe(start + 8000);

    (realm['clearInterval'] as typeof clearInterval)(intervalId);
    events.length = 0;
    host.controller.apply({ method: 'runFor', ms: 5000 });
    expect(events).toEqual([]);
  });

  it('refuses pauseAt before current clock time and holds Date under setFixedTime while timers run', async () => {
    const start = Date.parse('2030-12-31T23:59:59Z');
    const { realm, host } = runInRealm({ mode: 'paused', value: start });
    expect(() => host.controller.apply({ method: 'pauseAt', ms: start - 1 })).toThrow(/Cannot fast-forward to the past/);

    host.controller.apply({ method: 'setFixedTime', ms: start });
    let fired = false;
    (realm['setTimeout'] as typeof setTimeout)(() => { fired = true; }, 20);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fired).toBe(true);
    expect((realm['Date'] as DateConstructor).now()).toBe(start);
  });

  it('preserves native timer builtins on Symbol.for("e2e.bidi.clock")', () => {
    const { realm, host } = runInRealm({ mode: 'paused', value: 0 });
    expect(Reflect.get(realm, Symbol.for('e2e.bidi.clock'))).toBe(host);
    expect(typeof host.builtins.setTimeout).toBe('function');
    expect(typeof host.builtins.requestAnimationFrame).toBe('function');
  });
});

describe('ContextClock protocol coordination', () => {
  it('installs and replaces preload scripts and dispatches commands to open contexts', async () => {
    const fake = fakeBrowser('chromium');
    let nextScript = 0;
    fake.answers.set('script.addPreloadScript', () => ({ result: { script: `s${++nextScript}` } }));
    fake.answers.set('script.callFunction', () => ({ result: { type: 'success', realm: 'r1', result: { type: 'number', value: 1000 } } }));

    const clock = new ContextClock();
    await clock.apply(fake.browser.connection, 'uc1', ['tab1'], { method: 'install', ms: 1000 }, 'context.clock.install');
    await clock.apply(fake.browser.connection, 'uc1', ['tab1'], { method: 'pauseAt', ms: 2000 }, 'context.clock.pauseAt');

    expect(fake.calls('script.addPreloadScript')).toHaveLength(2);
    expect(fake.calls('script.removePreloadScript')).toEqual([{ method: 'script.removePreloadScript', params: { script: 's1' } }]);
    expect(fake.calls('script.callFunction')).toHaveLength(2);
  });
});
