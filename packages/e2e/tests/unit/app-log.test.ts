/**
 * The app log: what an engine reports the app did on its own is checked at
 * the session seam and waits for a step recorder to take it. A log line goes
 * to the attempt's app log with the step that was running, else the last
 * one, redacted and bounded; where the app went is an event of that step.
 */

import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { AppEvent, AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';

const ERROR: AppLogEntry = { source: 'console', level: 'error', text: 'boom' };
const log = (entry: AppLogEntry): AppEvent => ({ kind: 'log', entry });

describe('StepRecorder.recordAppEvent', () => {
  it('keeps a line with the running step, a late one with the last step, and an early one with none', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent(log({ source: 'network', level: 'warning', text: 'GET /favicon.ico 404' }), '2026-01-01T00:00:00.000Z');
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log(ERROR));
    });
    steps.recordAppEvent(log({ source: 'error', level: 'error', text: 'TypeError:   x\n  is undefined' }));
    expect(steps.appLog().map(({ source, level, text, step }) => ({ source, level, text, step }))).toEqual([
      { source: 'network', level: 'warning', text: 'GET /favicon.ico 404', step: undefined },
      { source: 'console', level: 'error', text: 'boom', step: 0 },
      { source: 'error', level: 'error', text: 'TypeError: x is undefined', step: 0 },
    ]);
    expect(steps.all()[0]!.events).toEqual([]);
  });

  it('keeps a line made inside a running step with that step, though a later one started since', async () => {
    const steps = new StepRecorder('attempt');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = steps.run('app', 'app.open', '/', async () => {
      await held;
      steps.recordAppEvent(log(ERROR));
    });
    const second = steps.run('screen', 'screen.tap', 'Save', async () => undefined);
    await second;
    release();
    await first;
    expect(steps.appLog().map((entry) => entry.step)).toEqual([0]);
  });

  it('redacts a line before cutting it to the report bound, and counts errors and info apart against their caps', async () => {
    const steps = new StepRecorder('attempt', { redact: (text) => text.replaceAll('hunter2', '[secret]') });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` }));
      for (let index = 0; index < 300; index += 1) steps.recordAppEvent(log(ERROR));
      for (let index = 0; index < 150; index += 1) steps.recordAppEvent(log({ source: 'console', level: 'info', text: `tick ${index}` }));
    });
    const logged = steps.appLog();
    expect(logged.filter((entry) => entry.level === 'error')).toHaveLength(200);
    expect(logged.filter((entry) => entry.level === 'info')).toHaveLength(100);
    expect(logged[0]!.text).toBe(`${'x'.repeat(295)}[sec…`);
  });

  it('tells where the app went under the running step, and one before the first step under it', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent({ kind: 'navigation', line: 'navigated to /login' });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent({ kind: 'navigation', line: 'the app opened a new tab at /help; the test stays on its page' });
    });
    expect(steps.all()[0]!.events.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: 'navigation', detail: 'navigated to /login' },
      { kind: 'navigation', detail: 'the app opened a new tab at /help; the test stays on its page' },
    ]);
    expect(steps.appLog()).toEqual([]);
  });

  it('holds no more navigations before the first step than a step takes events', async () => {
    const steps = new StepRecorder('attempt', { maxEventsPerStep: 3 });
    for (let index = 0; index < 10; index += 1) steps.recordAppEvent({ kind: 'navigation', line: `navigated to /${index}` });
    await steps.run('app', 'app.open', '/', async () => undefined);
    expect(steps.all()[0]!.events.map((event) => event.detail)).toEqual(['navigated to /0', 'navigated to /1', 'navigated to /2']);
  });
});

describe('the session app log route', () => {
  it('holds lines and navigations until a sink is routed, drops malformed ones, and sends later ones straight through', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web' });
    fake.emit(0, { type: 'console', level: 'error', text: 'boom' });
    fake.emit(0, { type: 'navigation', line: 'navigated to /login' });
    fake.emit(0, { type: 'stdout', text: 'not an event' } as unknown as EngineEvent);
    fake.emit(0, { type: 'network', url: '/no-method' } as unknown as EngineEvent);
    fake.emit(0, { type: 'console', level: 'error', text: '   ' });
    fake.emit(0, { type: 'navigation', line: '  ' });
    const heard: string[] = [];
    session.appLog.route((event) => heard.push(event.kind === 'log' ? event.entry.text : `to: ${event.line}`));
    fake.emit(0, { type: 'network', method: 'GET', url: '/late', status: 404 });
    expect(heard).toEqual(['boom', 'to: navigated to /login', 'GET /late 404']);
  });

  it('turns each typed log event into an entry of its own source, a request\'s level from its status or error', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web' });
    const heard: AppEvent[] = [];
    session.appLog.route((event) => heard.push(event));
    fake.emit(0, { type: 'console', level: 'warning', text: 'deprecated' });
    fake.emit(0, { type: 'pageError', text: 'TypeError: x is undefined' });
    fake.emit(0, { type: 'system', level: 'info', text: 'app moved to the background' });
    fake.emit(0, { type: 'network', method: 'GET', url: '/ok', status: 200 });
    fake.emit(0, { type: 'network', method: 'POST', url: '/broken', status: 503 });
    fake.emit(0, { type: 'network', method: 'GET', url: '/gone', error: 'net::ERR_FAILED' });
    expect(heard).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'warning', text: 'deprecated' } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'TypeError: x is undefined' } },
      { kind: 'log', entry: { source: 'system', level: 'info', text: 'app moved to the background' } },
      { kind: 'log', entry: { source: 'network', level: 'info', text: 'GET /ok 200' } },
      { kind: 'log', entry: { source: 'network', level: 'error', text: 'POST /broken 503' } },
      { kind: 'log', entry: { source: 'network', level: 'error', text: 'GET /gone net::ERR_FAILED' } },
    ]);
  });

  it('keeps the HTTP reason phrase and redacts its secrets in both the app log and onEvent', async () => {
    const fake = createFakeEngine();
    const redact = (text: string) => text.replaceAll('private-token', '[secret]');
    const events: EngineEvent[] = [];
    const session = await openEngineSession(fake.engine, { redact, onEvent: (event) => events.push(event) });
    const steps = new StepRecorder('attempt', { redact });
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    fake.emit(0, { type: 'network', method: 'GET', url: '/api', status: 503, statusText: 'Upstream maintenance: private-token' });
    expect(steps.appLog().map((entry) => entry.text)).toEqual(['GET /api 503 Upstream maintenance: [secret]']);
    expect(events).toMatchObject([{ type: 'network', statusText: 'Upstream maintenance: [secret]' }]);
  });

  it('holds each kind within its own quota before a sink is routed, dropping its oldest, so chatter never crowds out an error', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web' });
    for (let index = 0; index < 600; index += 1) fake.emit(0, { type: 'console', level: 'info', text: `tick ${index}` });
    for (let index = 0; index < 80; index += 1) fake.emit(0, { type: 'navigation', line: `navigated to /${index}` });
    fake.emit(0, { type: 'pageError', text: 'boom' });
    const heard: AppEvent[] = [];
    session.appLog.route((event) => heard.push(event));
    const info = heard.filter((event) => event.kind === 'log' && event.entry.level === 'info');
    expect(info).toHaveLength(500);
    expect(info[0]).toMatchObject({ entry: { text: 'tick 100' } });
    expect(heard.filter((event) => event.kind === 'navigation')).toHaveLength(50);
    expect(heard.at(-1)).toEqual({ kind: 'log', entry: { source: 'error', level: 'error', text: 'boom' } });
  });
});
