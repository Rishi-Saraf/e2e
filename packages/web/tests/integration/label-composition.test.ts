/**
 * An exact label query keeps its exactness when it composes: as a `has`
 * filter it picks the row whose control that label names and no row whose
 * label merely contains the text, and it still matches what the standalone
 * query matches, an aria-hidden marker in the label included. The fixture is
 * `/rows`; see its comment for the layout.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall, LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import type { WebEngine } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

function operation(): EngineCall {
  return call({ timeoutMs: 30_000 });
}

function byLabel(value: string, exact: boolean, visible?: boolean): LocatorExpression {
  const pattern: TextPattern = { kind: 'string', value, exact };
  return { kind: 'query', query: { kind: 'label', value: pattern, ...(visible === undefined ? {} : { visible }) } };
}

const rows: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } };

function rowsWith(has: LocatorExpression): LocatorExpression {
  return { kind: 'filter', source: rows, has };
}

function removeButtonOf(scope: LocatorExpression): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Remove', exact: true } },
    scope,
  };
}

interface Booted {
  readonly engine: WebEngine;
  readonly worker: WebWorker;
  readonly opened: OpenedHandle;
}

async function boot(app: FixtureApp): Promise<Booted> {
  const { engine, worker } = await startWorker({}, { app: appAt(undefined, { site: new URL(app.url).hostname }) });
  return { engine, worker, opened: await openHandle(worker) };
}

async function shutdown(booted: Booted | undefined): Promise<void> {
  await booted?.opened.close();
  await booted?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
}

describe('an exact label query composed as a has filter', () => {
  let app: FixtureApp;
  let booted: Booted | undefined;
  let handle: PlaywrightSurface;
  const op = operation();
  const locate = (expression: LocatorExpression) => handle.locate(expression, op);
  const testIds = (expression: LocatorExpression) => locate(expression).then((nodes) => nodes.map((node) => node.testId));

  beforeAll(async () => {
    app = await startFixtureApp();
    booted = await boot(app);
    ({ opened: { handle } } = booted);
    await handle.navigate({ url: `${app.url}/rows` }, op);
  });

  afterAll(async () => {
    await shutdown(booted);
    await app.close();
  });

  it('keeps the exact predicate: one row for the exact label, two for the substring, as standalone', async () => {
    expect((await locate(byLabel('Name', true))).map((node) => node.name)).toEqual(['Name', 'Name']);
    expect(await testIds(rowsWith(byLabel('Name', true)))).toEqual(['row-name', 'row-name-hidden']);
    expect(await testIds(rowsWith(byLabel('Name', false)))).toEqual(['row-last-name', 'row-name', 'row-name-hidden']);
    expect(await testIds(rowsWith(byLabel('Last Name', true)))).toEqual(['row-last-name']);
    expect(await testIds(rowsWith(byLabel('Nowhere', true)))).toEqual([]);
  });

  it('reads the label as the standalone query does: an aria-hidden marker never hides the row', async () => {
    expect(await testIds(rowsWith(byLabel('Name*', true)))).toEqual([]);
    expect(await testIds(rowsWith(byLabel('Say "hi" >> now', true)))).toEqual(['row-quoted']);
  });

  it('keeps the visible flag when composed: a row whose matching input is hidden drops out', async () => {
    expect((await locate(byLabel('Name', true, true))).map((node) => node.states?.hidden)).toEqual([undefined]);
    expect(await testIds(rowsWith(byLabel('Name', true, true)))).toEqual(['row-name']);
    expect(await testIds(rowsWith(byLabel('Name', false, true)))).toEqual(['row-last-name', 'row-name']);
  });

  it('unions two queries in document order, counting an overlapping row once', async () => {
    const testId = (value: string): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
    });
    const union: LocatorExpression = { kind: 'union', left: testId('row-quoted'), right: testId('row-last-name') };
    expect(await testIds(union)).toEqual(['row-last-name', 'row-quoted']);
    expect(await testIds({ kind: 'union', left: testId('row-quoted'), right: testId('row-quoted') })).toEqual(['row-quoted']);
    expect(await testIds({ kind: 'index', source: union, index: 'first' })).toEqual(['row-last-name']);
  });

  it('composes onto a position and a child query, and acts on the row it picked', async () => {
    const remove = removeButtonOf({ kind: 'index', source: rowsWith(byLabel('Name', true)), index: 'first' });
    const [button] = await locate(remove);
    expect(button).toBeDefined();
    await handle.perform(button!.ref, { kind: 'tap' }, op);
    expect(await testIds(rows)).toEqual(['row-last-name', 'row-quoted', 'row-name-hidden']);
    expect(await testIds(byLabel('Last Name', true))).toHaveLength(1);
  });

  it('matches an NFD and NBSP label with an NFC exact label query, standalone and composed', async () => {
    const labelNfdNbsp = `Apple\u00A0${'계정'.normalize('NFD')}`;
    const page = await handle.ensurePage();
    await page.evaluate((labelText) => {
      const list = document.querySelector('ul');
      const li = document.createElement('li');
      li.setAttribute('data-testid', 'row-unicode-label');
      const label = document.createElement('label');
      label.setAttribute('for', 'unicode-label-input');
      label.textContent = labelText;
      const input = document.createElement('input');
      input.id = 'unicode-label-input';
      input.setAttribute('data-testid', 'unicode-label-input');
      li.append(label, input);
      list?.append(li);
    }, labelNfdNbsp);
    try {
      expect(await testIds(byLabel('Apple 계정', true))).toEqual(['unicode-label-input']);
      expect(await testIds(rowsWith(byLabel('Apple 계정', true)))).toEqual(['row-unicode-label']);
    } finally {
      await page.evaluate(() => document.querySelector('[data-testid="row-unicode-label"]')?.remove());
    }
  });
});
