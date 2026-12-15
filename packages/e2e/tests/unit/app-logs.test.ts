/**
 * `app.logs` and `app.errors`: the console entries and uncaught errors an
 * engine reports, checked once by the session for the app log and
 * `onEvent`, kept whole for the attempt apart from the trace's app log,
 * read redacted, and refused on an engine that does not declare them.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { SessionEvent } from '@e2e-dev/core/lib/engine/session';
import type { AppEvent, AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { AppError, LogEntry } from '@e2e-dev/core/lib/types';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

const AT = '2026-01-01T00:00:00.000Z';

/** An attempt on a fake engine that declares `logs` and `errors` unless told otherwise, with what a test reads back. */
async function attempt(behavior: FakeEngineBehavior = {}, options: { readonly redact?: (text: string) => string } = {}) {
  const fake = createFakeEngine({ logs: true, errors: true, ...behavior });
  const { fixtures, steps } = await attemptFixtures(fake.engine, options);
  return {
    steps,
    app: fixtures.app,
    report: (entry: AppLogEntry, at = AT) => steps.recordAppEvent({ kind: 'log', entry }, at),
  };
}

/** What `act` threw or rejected with: some refusals are thrown before a promise exists. */
async function failure(act: () => unknown): Promise<unknown> {
  try {
    await act();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Replaces each secret in `known` with `[secret]`, whatever `known` holds when it is called. */
function redactor(known: Set<string>): (text: string) => string {
  return (text) => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
}

/** The part of a cut `field` kept before its marker, and how many characters the marker says it left out; undefined when it was not cut. */
function cutParts(field: string): { readonly kept: string; readonly left: number } | undefined {
  const match = /^([\s\S]*)…\[cut: (\d+) more characters\]$/.exec(field);
  return match === null ? undefined : { kept: match[1] ?? '', left: Number(match[2]) };
}

/** Checks that `field` is `whole` cut to at most `cap` characters, its marker included, and never inside a character. */
function expectCutFrom(field: string, whole: string, cap: number): void {
  const parts = cutParts(field);
  expect(field.length).toBeLessThanOrEqual(cap);
  expect(parts).toBeDefined();
  expect(whole.startsWith(parts?.kept ?? '\0')).toBe(true);
  expect(parts?.left).toBe(whole.length - (parts?.kept.length ?? 0));
  expect(parts?.kept).not.toMatch(/[\uD800-\uDBFF]$/);
}

const texts = (entries: readonly LogEntry[]): string[] => entries.map((entry) => entry.text);
const messages = (errors: readonly AppError[]): string[] => errors.map((error) => error.message);

describe('app.logs and app.errors', () => {
  it('return the console entries and errors whole, in the order they arrived, leaving network and system lines to the trace', async () => {
    const { app, report } = await attempt();
    const long = `${'x'.repeat(400)} end`;
    report({ source: 'console', level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
    report({ source: 'network', level: 'error', text: 'GET /api 500' });
    report({ source: 'error', level: 'error', text: 'TypeError: x is undefined', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' } });
    report({ source: 'system', level: 'warning', text: 'low memory' });
    report({ source: 'error', level: 'error', text: 'Uncaught boom' });
    report({ source: 'console', level: 'warning', text: 'careful' });

    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { at: AT, level: 'warning', text: 'careful' },
    ]);
    expect(await app.errors.snapshot()).toEqual([
      { at: AT, name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' },
      { at: AT, name: '', message: 'Uncaught boom', stack: '' },
    ]);
  });

  it('cuts each text field to 65,536 characters after redacting it, never inside a character, saying how much it left out', async () => {
    const cap = 65_536;
    const { app, report } = await attempt({}, { redact: (text) => text.replaceAll('hunter2', 'S') });
    const url = `https://shop.test/${'u'.repeat(cap)}`;
    const message = 'm'.repeat(cap + 5);
    // The emoji's first half sits just before where a 5-digit marker starts.
    const stack = `${'s'.repeat(cap - 30)}😀${'t'.repeat(100)}`;
    report({ source: 'console', level: 'info', text: `hunter2${'x'.repeat(cap)}`, location: { url } });
    report({ source: 'console', level: 'info', text: 'x'.repeat(cap) });
    report({ source: 'error', level: 'error', text: 'Error', error: { name: 'Error', message, stack } });

    const [cut, whole] = await app.logs.snapshot();
    expect(cut?.text.startsWith('S')).toBe(true);
    expectCutFrom(cut?.text ?? '', `S${'x'.repeat(cap)}`, cap);
    expectCutFrom(cut?.location?.url ?? '', url, cap);
    expect(whole?.text).toBe('x'.repeat(cap));
    const [error] = await app.errors.snapshot();
    expect(error?.name).toBe('Error');
    expectCutFrom(error?.message ?? '', message, cap);
    expectCutFrom(error?.stack ?? '', stack, cap);
    expect(cutParts(error?.stack ?? '')?.kept).toBe('s'.repeat(cap - 30));
  });

  it('returns a new array each time and records each read as a resource step', async () => {
    const { app, report, steps } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    const first = await app.logs.snapshot();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(texts(first)).toEqual(['one']);
    expect(texts(await app.logs.snapshot())).toEqual(['one', 'two']);
    await app.errors.snapshot();
    expect(steps.all().map((step) => [step.kind, step.api, step.label, step.status])).toEqual([
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.errors.snapshot', '', 'passed'],
    ]);
  });

  it('reads nothing before the app opens, never failing for it', async () => {
    const { app } = await attempt();
    expect(await app.logs.snapshot()).toEqual([]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(await app.logs.watch().snapshot()).toEqual([]);
  });

  it('keeps debug entries out of the trace, and traceOnly entries out of app.logs and app.errors', async () => {
    const { app, report, steps } = await attempt();
    report({ source: 'console', level: 'debug', text: 'tick' });
    report({ source: 'console', level: 'warning', text: '[engine] dialog dismissed', traceOnly: true });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect((await app.logs.snapshot()).map(({ level, text }) => ({ level, text }))).toEqual([
      { level: 'debug', text: 'tick' },
      { level: 'info', text: 'ready' },
    ]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(steps.appLog().map(({ source, level, text }) => ({ source, level, text }))).toEqual([
      { source: 'console', level: 'warning', text: '[engine] dialog dismissed' },
      { source: 'error', level: 'error', text: 'engine notice' },
      { source: 'console', level: 'info', text: 'ready' },
    ]);
  });

  it('keeps 500 entries in each of its three buffers, dropping the oldest, so chatter never pushes out an error', async () => {
    const { app, report } = await attempt();
    report({ source: 'error', level: 'error', text: 'first error' });
    report({ source: 'console', level: 'error', text: 'first console error' });
    for (let index = 0; index < 600; index += 1) report({ source: 'console', level: index % 2 === 0 ? 'info' : 'debug', text: `chatter ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'console', level: 'warning', text: `warning ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'error', level: 'error', text: `error ${index}` });

    const logs = await app.logs.snapshot();
    const errors = await app.errors.snapshot();
    expect(logs.filter((entry) => entry.level === 'info' || entry.level === 'debug').map((entry) => entry.text)).toEqual(
      Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
    );
    expect(logs.filter((entry) => entry.level === 'error' || entry.level === 'warning')).toHaveLength(500);
    expect(logs.find((entry) => entry.level === 'error')?.text).toBe('first console error');
    expect(messages(errors)).toHaveLength(500);
    expect(errors[0]?.message).toBe('first error');
    // Both console buffers read back as one list, oldest first.
    expect(texts(logs)).toEqual([
      'first console error',
      ...Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
      ...Array.from({ length: 499 }, (_, index) => `warning ${index}`),
    ]);

    report({ source: 'console', level: 'error', text: 'one more' });
    const after = (await app.logs.snapshot()).filter((entry) => entry.level === 'error' || entry.level === 'warning');
    expect(after).toHaveLength(500);
    expect(after[0]?.text).toBe('warning 0');
    expect(after.at(-1)?.text).toBe('one more');
  });

  it.each(['logs', 'errors'] as const)('refuses arguments to app.%s.snapshot() and watch()', async (kind) => {
    const { app } = await attempt();
    const stream = app[kind] as unknown as Record<'snapshot' | 'watch', (...args: unknown[]) => unknown>;
    expect(await failure(() => stream.snapshot({ level: 'error' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: `app.${kind}.snapshot() takes no arguments` });
    expect(await failure(() => stream.watch('extra'))).toMatchObject({ code: 'INVALID_ARGUMENT', message: `app.${kind}.watch() takes no arguments` });
  });
});

describe('an engine that does not declare logs or errors', () => {
  it.each(['logs', 'errors'] as const)('refuses every read of app.%s with UNSUPPORTED_CAPABILITY, and records the failed snapshot', async (kind) => {
    const { app, steps } = await attempt(kind === 'logs' ? { logs: false } : { errors: false });
    const refusal = { code: 'UNSUPPORTED_CAPABILITY', message: `app.${kind} needs an engine that declares ${kind}, and the engine of this target does not` };
    expect(await failure(() => app[kind].snapshot())).toMatchObject(refusal);
    expect(await failure(() => app[kind].watch())).toMatchObject(refusal);
    expect(steps.all().map((step) => [step.api, step.status])).toEqual([[`app.${kind}.snapshot`, 'failed']]);
  });

  it('reads the one it declared', async () => {
    const { app, report } = await attempt({ errors: false });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect(texts(await app.logs.snapshot())).toEqual(['ready']);
  });
});

describe('watch', () => {
  it('holds only what arrives after it, apart from the view it came from and from other watches', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'before' });
    const watched = app.logs.watch();
    expect(await watched.snapshot()).toEqual([]);
    report({ source: 'console', level: 'info', text: 'middle' });
    const later = watched.watch();
    report({ source: 'console', level: 'info', text: 'after' });
    // An error takes a place in the same sequence, so a log watch set after it starts past it.
    report({ source: 'error', level: 'error', text: 'boom' });
    expect(texts(await app.logs.snapshot())).toEqual(['before', 'middle', 'after']);
    expect(texts(await watched.snapshot())).toEqual(['middle', 'after']);
    expect(texts(await later.snapshot())).toEqual(['after']);
    expect(messages(await app.errors.watch().snapshot())).toEqual([]);
  });

  it('holds what arrives after it on its own kind only', async () => {
    const { app, report } = await attempt();
    const errors = app.errors.watch();
    report({ source: 'console', level: 'error', text: 'console error' });
    report({ source: 'error', level: 'error', text: 'uncaught' });
    expect(messages(await errors.snapshot())).toEqual(['uncaught']);
  });
});

describe('redaction', () => {
  it.each([
    { when: 'learned after it arrived', before: [], after: ['hunter2'] },
    { when: 'known when it arrived, and taken back since, as a session beside the attempt does when it closes', before: ['hunter2'], after: [] },
  ])('redacts every text field of an entry and an error with a secret $when', async ({ before, after }) => {
    const known = new Set<string>(before);
    const { app, report, steps } = await attempt({}, { redact: redactor(known) });
    report({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2', line: 1 } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'hunter2Error', message: 'bad hunter2', stack: 'at hunter2 (app.js)' } });

    known.clear();
    for (const secret of after) known.add(secret);
    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]', line: 1 } },
    ]);
    expect(await app.errors.snapshot()).toEqual([{ at: AT, name: '[secret]Error', message: 'bad [secret]', stack: 'at [secret] (app.js)' }]);
    expect(steps.appLog().map((record) => record.text)).toEqual(['token [secret] (at https://shop.test/?t=[secret]:1)', 'x']);
  });

  it('redacts a secret learned mid-attempt in the trace\'s app log, before cutting it', async () => {
    const known = new Set<string>();
    const { app, report, steps } = await attempt({}, { redact: redactor(known) });
    report({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` });
    report({ source: 'network', level: 'warning', text: 'GET /?t=hunter2 401' });

    known.add('hunter2');
    expect(steps.appLog().map((record) => record.text)).toEqual([`${'x'.repeat(295)}[sec…`, 'GET /?t=[secret] 401']);
    expect(texts(await app.logs.snapshot())).toEqual([`${'x'.repeat(295)}[secret] and more`]);
  });

  it('keeps a secret that spans an error\'s name and message redacted, whether known when it arrived or learned later', async () => {
    const known = new Set(['Error: hunt']);
    const { app, report } = await attempt({}, { redact: redactor(known) });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    // Learned after the second error arrived: it spans the name, the `: `, and the message.
    known.add('Token: abc');
    expect(await app.errors.snapshot()).toMatchObject([
      { name: '', message: '[secret]er2 failed', stack: '[secret]er2 failed' },
      { name: '', message: '[secret]: def', stack: '' },
    ]);
  });

  it('redacts a provider key a test sets after an entry arrived', async () => {
    const key = `sk-late-${'k'.repeat(24)}`;
    const { app, report } = await attempt({}, { redact: (text) => processSecrets.redact(text) });
    report({ source: 'console', level: 'info', text: `using ${key}` });
    process.env.ANTHROPIC_API_KEY = key;
    try {
      const [entry] = await app.logs.snapshot();
      expect(entry?.text).not.toContain(key);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('tells where a console line came from in the trace\'s app log, its URL redacted, and keeps it apart in app.logs', async () => {
    const { app, report, steps } = await attempt({}, { redact: redactor(new Set(['hunter2'])) });
    report({ source: 'console', level: 'warning', text: 'careful', location: { url: 'https://shop.test/app.js?t=hunter2', line: 12, column: 3 } });
    report({ source: 'console', level: 'info', text: 'no line', location: { url: 'node:internal/main' } });
    report({ source: 'console', level: 'info', text: 'no url', location: { url: '' } });
    expect(steps.appLog().map((record) => record.text)).toEqual([
      'careful (at https://shop.test/app.js?t=[secret]:12)',
      'no line (at node:internal/main)',
      'no url',
    ]);
    expect((await app.logs.snapshot())[0]).toMatchObject({ text: 'careful', location: { url: 'https://shop.test/app.js?t=[secret]', line: 12, column: 3 } });
  });
});

describe('the session seam', () => {
  /** What the app log and a program's `onEvent` take of the events a handle reports, after the session's checks. */
  async function routed(events: readonly unknown[], redact?: (text: string) => string): Promise<{ logged: AppEvent[]; heard: SessionEvent[] }> {
    const fake = createFakeEngine();
    const heard: SessionEvent[] = [];
    const session = await openEngineSession(fake.engine, { onEvent: (event) => heard.push(event), ...(redact === undefined ? {} : { redact }) });
    const logged: AppEvent[] = [];
    session.appLog.route((event) => logged.push(event));
    for (const event of events) fake.emit(0, event as EngineEvent);
    return { logged, heard };
  }

  it('passes the contract\'s fields on to both, and nothing else an engine put on an event', async () => {
    const line = {
      type: 'console', level: 'debug', text: 'tick',
      location: { url: 'https://shop.test/app.js', line: 1, column: 2, extra: true },
      traceOnly: false, extra: 'dropped',
    };
    const error = { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '', cause: 'x' }, traceOnly: true, extra: 'dropped' };
    const { logged, heard } = await routed([line, error]);
    expect(logged).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'debug', text: 'tick', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, traceOnly: true } },
    ]);
    expect(heard).toEqual([
      { type: 'console', level: 'debug', text: 'tick', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } },
      { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, traceOnly: true },
    ]);
  });

  it.each([
    { error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (app.js:3:1)\n    at app.js:9:2' }, text: 'TypeError: x is undefined at load (app.js:3:1)' },
    { error: { name: '', message: 'plain', stack: '' }, text: 'plain' },
    { error: { name: '', message: '', stack: '' }, text: 'Uncaught error' },
  ])('gives a pageError with no text the line "$text" for both', async ({ error, text }) => {
    const { logged, heard } = await routed([{ type: 'pageError', error }]);
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'error', level: 'error', text, error } }]);
    expect(heard).toEqual([{ type: 'pageError', text, error }]);
  });

  it.each([
    { field: 'an unknown level', event: { type: 'console', level: 'trace', text: 'ok' } },
    { field: 'no text', event: { type: 'console', level: 'info' } },
    { field: 'blank text', event: { type: 'console', level: 'info', text: '  ' } },
    { field: 'a traceOnly that is no boolean', event: { type: 'console', level: 'info', text: 'ok', traceOnly: 1 } },
    { field: 'a location that is no object', event: { type: 'console', level: 'info', text: 'ok', location: 'app.js:1' } },
    { field: 'a line from 0', event: { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', line: 0 } } },
    { field: 'a fractional column', event: { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', column: 1.5 } } },
    { field: 'a location with no URL', event: { type: 'console', level: 'info', text: 'ok', location: { line: 1 } } },
    { field: 'error parts with no stack', event: { type: 'pageError', text: 'boom hunter2', error: { name: 'Error', message: 'hunter2' } } },
    { field: 'error parts that are no object', event: { type: 'pageError', error: 'boom hunter2' } },
    { field: 'neither text nor error parts', event: { type: 'pageError' } },
    { field: 'text that is no string', event: { type: 'pageError', text: 7, error: { name: 'Error', message: 'boom', stack: '' } } },
  ])('drops an event with $field whole, from the app log and from onEvent', async ({ event }) => {
    expect(await routed([event], redactor(new Set(['hunter2'])))).toEqual({ logged: [], heard: [] });
  });

  it('never tells onEvent a pageError whose error parts are malformed, so none of their text escapes redaction', async () => {
    const leaked = { type: 'pageError', text: 'boom', error: { name: 'hunter2', message: 'hunter2', stack: 7, extra: 'hunter2' } };
    const { logged, heard } = await routed([leaked, { type: 'pageError', text: 'kept', error: { name: 'Error', message: 'hunter2', stack: '' } }], redactor(new Set(['hunter2'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'error', level: 'error', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } } }]);
    expect(heard).toEqual([{ type: 'pageError', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } }]);
  });

  it('tells a program its events with every text redacted, the error\'s parts, a secret across its name and message, and the location\'s URL included', async () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '[secret]').replaceAll('Leak: pw', '[secret]');
    const { heard } = await routed([
      { type: 'console', level: 'info', text: 'pw hunter2', location: { url: 'https://shop.test/?k=hunter2', line: 3 } },
      { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2\n    at f' } },
      { type: 'pageError', error: { name: 'Leak', message: 'pw ok', stack: '' }, cause: 'hunter2' },
    ], redact);
    expect(heard).toEqual([
      { type: 'console', level: 'info', text: 'pw [secret]', location: { url: 'https://shop.test/?k=[secret]', line: 3 } },
      { type: 'pageError', text: 'Error: bad [secret] at f', error: { name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]\n    at f' } },
      { type: 'pageError', text: '[secret] ok', error: { name: '', message: '[secret] ok', stack: '' } },
    ]);
  });

  it('tells a program a provider key the host set after the session opened redacted, from the first event that prints it', async () => {
    const key = `sk-host-${'h'.repeat(24)}`;
    process.env.ANTHROPIC_API_KEY = key;
    try {
      const { logged, heard } = await routed([
        { type: 'console', level: 'info', text: `using ${key}` },
        { type: 'network', method: 'GET', url: `https://shop.test/${key}`, status: 500 },
      ], (text) => processSecrets.redact(text));
      expect(JSON.stringify(heard)).not.toContain(key);
      expect(JSON.stringify(logged)).not.toContain(key);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('keeps the URL of a failed request whose host holds a secret, with the secret redacted', async () => {
    const { logged, heard } = await routed([{ type: 'network', method: 'GET', url: 'https://hunter2.shop.test/api?x=1', status: 500 }], redactor(new Set(['hunter2'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'error', text: 'GET https://[secret].shop.test/api 500' } }]);
    expect(heard).toEqual([{ type: 'network', method: 'GET', url: 'https://[secret].shop.test/api?x=1', status: 500 }]);
  });

  it('redacts the whole URL of a failed request when a secret runs from its path into its query', async () => {
    const { logged } = await routed([{ type: 'network', method: 'POST', url: 'https://hooks.shop.test/T0/B1?token=x9', status: 404 }], redactor(new Set(['https://hooks.shop.test/T0/B1?token=x9'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'warning', text: 'POST [secret] 404' } }]);
  });

  it('holds each kind apart while no recorder takes them, so console warnings never push out an uncaught error or an info line', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine);
    for (let index = 0; index < 110; index += 1) fake.emit(0, { type: 'console', level: 'debug', text: `tick ${index}` });
    fake.emit(0, { type: 'console', level: 'info', text: 'ready' });
    for (let index = 0; index < 210; index += 1) fake.emit(0, { type: 'console', level: 'warning', text: `careful ${index}` });
    fake.emit(0, { type: 'pageError', text: 'boom' });

    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    const logs = await app.logs.snapshot();
    expect(logs.filter((entry) => entry.level === 'debug')).toHaveLength(110);
    expect(logs.filter((entry) => entry.level === 'warning')).toHaveLength(210);
    expect(logs[110]).toMatchObject({ level: 'info', text: 'ready' });
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('redacts what it holds with the secrets known when it arrived, so a secret a closed session took back stays hidden', async () => {
    const known = new Set(['hunter2']);
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine, { redact: redactor(known) });
    fake.emit(0, { type: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } });
    fake.emit(0, { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2' } });
    fake.emit(0, { type: 'network', method: 'GET', url: 'https://shop.test/?t=hunter2', status: 500 });

    known.clear();
    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    expect(await app.logs.snapshot()).toMatchObject([{ text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } }]);
    expect(await app.errors.snapshot()).toMatchObject([{ name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]' }]);
    expect(steps.appLog().map((record) => record.text).join('\n')).not.toContain('hunter2');
  });

  it('holds the engine\'s own traceOnly lines apart, so a burst of them never pushes out an app\'s log or error', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine);
    fake.emit(0, { type: 'console', level: 'info', text: 'ready' });
    fake.emit(0, { type: 'pageError', text: 'boom' });
    for (let index = 0; index < 600; index += 1) fake.emit(0, { type: 'console', level: 'info', text: `[engine] note ${index}`, traceOnly: true });

    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    expect(texts(await app.logs.snapshot())).toEqual(['ready']);
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('cuts each text field of what it holds as app.logs keeps it', async () => {
    const cap = 65_536;
    const text = 'x'.repeat(cap * 2);
    const { logged } = await routed([
      { type: 'console', level: 'info', text, location: { url: `https://shop.test/${text}` } },
      { type: 'pageError', error: { name: text, message: text, stack: text } },
    ]);
    const fields = logged.flatMap((event) => (event.kind === 'log' ? [event.entry.text, event.entry.location?.url ?? '', ...Object.values(event.entry.error ?? {})] : []));
    expect(fields.filter((field) => field !== '')).toHaveLength(6);
    for (const field of fields.filter((each) => each !== '')) expect(field.length).toBeLessThanOrEqual(cap);
  });

  it('holds what arrives while let go with traceOnly as the trace\'s alone, until the next route', async () => {
    const session = await openEngineSession(createFakeEngine().engine);
    const events: AppEvent[] = [];
    const line = (text: string): AppLogEntry => ({ source: 'console', level: 'info', text });
    session.appLog.route(undefined, { traceOnly: true });
    session.appLog.push(line('between members'));
    session.appLog.navigated('navigated to /next');
    session.appLog.route((event) => events.push(event));
    session.appLog.push(line('during'));
    session.appLog.route(undefined);
    session.appLog.push(line('held'));
    session.appLog.route((event) => events.push(event));
    expect(events).toEqual([
      { kind: 'log', entry: { ...line('between members'), traceOnly: true } },
      { kind: 'navigation', line: 'navigated to /next' },
      { kind: 'log', entry: line('during') },
      { kind: 'log', entry: line('held') },
    ]);
  });

  it('reads the handle\'s logs and errors declarations', async () => {
    const declared = await openEngineSession(createFakeEngine({ logs: true, errors: true }).engine);
    const bare = await openEngineSession(createFakeEngine().engine);
    expect([declared.reportsLogs, declared.reportsErrors, bare.reportsLogs, bare.reportsErrors]).toEqual([true, true, false, false]);
  });
});

describe('the engine contract', () => {
  /** An engine whose one handle declares `flags` beside `dispose`. */
  const toy = (flags: Record<string, unknown>) =>
    defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      start: async () => ({ open: async () => ({ ...flags, dispose: async () => undefined }), dispose: async () => undefined }),
    });

  it('refuses a handle whose logs or errors is not a boolean with ENGINE_FAILURE', async () => {
    await expect(openEngineSession(toy({ logs: 'yes' }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares logs as string, not a boolean') });
    await expect(openEngineSession(toy({ errors: 1 }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares errors as number, not a boolean') });
    expect((await openEngineSession(toy({ logs: false }))).reportsLogs).toBe(false);
  });
});
