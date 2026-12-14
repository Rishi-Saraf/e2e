/** Browser observation, locator, input and artifact behavior in fresh contexts on one browser. */

import { describe, expect, it } from 'vitest';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';
import { selectorNode } from '../../src/locators.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';
import { lifecycleApp, byRole, operation, sharedHandles, withHandle, walk } from '../helpers/lifecycle.ts';

describe('web engine lifecycle', () => {
  const app = lifecycleApp();

  it('renders at deviceScaleFactor: screen.screenshot() is at device pixels, the observation at CSS pixels', async () => {
    const engine = web({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 2 });
    await withHandle(engine, app(), async (handle) => {
      await handle.navigate({ url: `${app().url}/form` }, operation());
      expect(await surfaceOf(engine)!.page().evaluate(() => devicePixelRatio)).toBe(2);

      expect(decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())))).toMatchObject({ width: 800, height: 600 });

      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.viewport).toEqual({ width: 400, height: 300 });
      expect(snapshot.pixels).toEqual({ data: expect.any(Uint8Array), mediaType: 'image/png' });
      expect(decodePng(snapshot.pixels!.data)).toMatchObject({ width: 400, height: 300 });
    });
  });

  it('keeps deviceScaleFactor on the contexts that replace the first: a state reset and a session restore', async () => {
    const engine = web({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 2 });
    await withHandle(engine, app(), async (handle) => {
      const ratio = (): Promise<number> => surfaceOf(engine)!.page().evaluate(() => devicePixelRatio);
      await handle.navigate({ url: `${app().url}/form` }, operation());
      const state = await handle.storage!.get(operation());

      await handle.reset(operation());
      await handle.navigate({ url: `${app().url}/form` }, operation());
      expect(await ratio()).toBe(2);

      await handle.storage!.set(state, operation());
      await handle.navigate({ url: `${app().url}/form` }, operation());
      expect(await ratio()).toBe(2);
    });
  });

  it('follows the window under viewport: null, reports the measured size, and swipes by it', async () => {
    const engine = web({ viewport: null });
    await withHandle(engine, app(), async (handle) => {
      await handle.navigate({ url: `${app().url}/form` }, operation());
      const page = surfaceOf(engine)!.page();
      expect(page.viewportSize()).toBeNull();
      const measured = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      expect(measured.width).toBeGreaterThan(0);
      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.viewport).toEqual(measured);
      expect(snapshot.pixels).toBeDefined();

      await page.setContent('<div style="height: 5000px">tall</div>');
      await handle.perform(snapshot.root.ref, { kind: 'swipe', direction: 'down' }, operation());
      await page.waitForFunction(() => window.scrollY > 0);
      expect(await page.evaluate(() => window.scrollY)).toBe(Math.round(measured.height / 2));
    });
  });


  describe('on one shared browser, a fresh handle per test', () => {
    const { engine, inHandle } = sharedHandles(app);

    it('observes a semantic tree and locates by display value in one round trip', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/form` }, operation());

        const snapshot = await handle.observe({}, operation());
        expect(snapshot.root.ref.id).toBe('root');
        expect(snapshot.root.role).toBe('document');
        expect(snapshot.root.children?.length ?? 0).toBeGreaterThan(0);
        expect(snapshot.location).toBe(`${app().url}/form`);
        expect(snapshot.viewport).toEqual({ width: 1280, height: 720 });

        // displayValue is filtered from the values the batch read returned:
        // two inputs hold "alpha", one holds "beta".
        const alphas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'alpha', exact: true } } },
          operation(),
        );
        expect(alphas.map((node) => node.value)).toEqual(['alpha', 'alpha']);
        const betas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'beta', exact: true } } },
          operation(),
        );
        expect(betas).toHaveLength(1);
        // A single-match ref performs against the strict locator.
        await handle.perform(betas[0]!.ref, { kind: 'fill', value: 'gamma', sensitive: false }, operation());
        const gammas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'gamma', exact: true } } },
          operation(),
        );
        expect(gammas.map((node) => node.name)).toEqual(['Second']);
      });
    });

    it('reports pressed and heading level, queries by them, and performs pointer actions on nodes and at points', async () => {
      await inHandle(async (handle) => {
        const op = () => operation();
        await handle.navigate({ url: `${app().url}/pointer` }, op());

        const snapshot = await handle.observe({}, op());
        const nodes = [...walk(snapshot.root)];
        const heading = nodes.find((node) => node.role === 'heading');
        expect(heading).toMatchObject({ name: 'Pointer', level: 2 });
        expect(nodes.find((node) => node.name === 'Mute')?.states).toMatchObject({ pressed: false });
        expect(nodes.filter((node) => node.role !== 'heading').every((node) => node.level === undefined)).toBe(true);

        const heading2: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, level: 2 },
        };
        const heading1: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, level: 1 },
        };
        expect((await handle.locate(heading2, op())).map((node) => node.name)).toEqual(['Pointer']);
        expect(await handle.locate(heading1, op())).toEqual([]);

        const pressed = (value: boolean): LocatorExpression => ({
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { pressed: value } },
        });
        expect(await handle.locate(pressed(true), op())).toEqual([]);
        const [mute] = await handle.locate(pressed(false), op());
        await handle.perform(mute!.ref, { kind: 'tap' }, op());
        expect((await handle.locate(pressed(true), op())).map((node) => node.name)).toEqual(['Mute']);

        const [menuTarget] = await handle.locate(selectorNode('#menu-target'), op());
        await handle.perform(menuTarget!.ref, { kind: 'secondaryTap' }, op());
        const [afterMenu] = await handle.locate(selectorNode('#menu-target'), op());
        expect(afterMenu?.text).toBe('context menu');

        // Every pointer kind at a bare point, read back from the page's event log.
        expect(handle.pointerActions.kinds).toEqual(['tap', 'doubleTap', 'secondaryTap', 'longPress', 'hover', 'dragTo', 'swipe', 'swipeTo']);
        await handle.performAt({ x: 150, y: 350 }, { kind: 'tap' }, op());
        await handle.performAt({ x: 160, y: 360 }, { kind: 'doubleTap' }, op());
        await handle.performAt({ x: 170, y: 370 }, { kind: 'secondaryTap' }, op());
        await handle.performAt({ x: 180, y: 380 }, { kind: 'longPress', durationMs: 120 }, op());
        await handle.performAt({ x: 190, y: 390 }, { kind: 'hover' }, op());
        await handle.performAt({ x: 200, y: 400 }, { kind: 'dragTo', target: { x: 300, y: 450 } }, op());
        await handle.performAt({ x: 210, y: 410 }, { kind: 'swipe', direction: 'down' }, op());
        // A fractional path lands on whole pixels: the browser would truncate it a pixel early.
        await handle.performAt({ x: 220.6, y: 420.4 }, { kind: 'swipeTo', target: { x: 320.5, y: 460.5 } }, op());
        const [log] = await handle.locate(selectorNode('#log'), op());
        const lines = (log?.text ?? '').split('\n').filter((line) => line !== '');
        expect(lines).toContain('click:150,350');
        expect(lines.filter((line) => line.startsWith('dblclick:'))).toEqual(['dblclick:160,360']);
        expect(lines).toContain('contextmenu:170,370');
        expect(lines).toContain('mousedown:180,380');
        expect(lines).toContain('mouseup:180,380');
        expect(lines).toContain('mousedown:200,400');
        expect(lines).toContain('mouseup:300,450');
        expect(lines.some((line) => line.startsWith('wheel:210,410:') && Number(line.split(':')[2]) > 0)).toBe(true);
        expect(lines).toContain('mousedown:221,420');
        expect(lines).toContain('mouseup:321,461');
      });
    });

    it('keeps tree attributes bounded while node reads expose every attribute', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/` }, operation());

        const snapshot = await handle.observe({}, operation());
        const treeNodes = [...walk(snapshot.root)];
        expect(treeNodes.some((node) => node.attributes?.class === 'card active')).toBe(false);
        expect(treeNodes.some((node) => node.attributes?.readonly !== undefined)).toBe(false);
        expect(treeNodes.some((node) => node.attributes?.['data-extra'] !== undefined)).toBe(false);

        const [card] = await handle.locate(selectorNode('#class-card'),
          operation(),
        );
        expect(card?.attributes).toMatchObject({
          class: 'card active',
          'data-extra': 'node-only',
        });
        expect(card?.attributes?.readonly).toBeUndefined();
        const [readonly] = await handle.locate(selectorNode('#readonly'),
          operation(),
        );
        expect(readonly?.attributes?.readonly).toBe('');
      });
    });

    it('selects positionally among display-value matches and keeps composition honest', async () => {
      const shared: LocatorExpression = {
        kind: 'query',
        query: { kind: 'displayValue', value: { kind: 'string', value: 'shared', exact: true } },
      };
      const names = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.name);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/values` }, operation());

        // Positions are relative to the value-filtered matches, not to every
        // form control on the page: "Other" sits between none of them.
        expect(names(await handle.locate(shared, operation()))).toEqual(['First', 'Second', 'Third']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 'first' }, operation()))).toEqual(['First']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 1 }, operation()))).toEqual(['Second']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 'last' }, operation()))).toEqual(['Third']);
        expect(await handle.locate({ kind: 'index', source: shared, index: 3 }, operation())).toEqual([]);

        // Positions chain innermost first: first() of last() is still the last match.
        const firstOfLast = await handle.locate({ kind: 'index', source: { kind: 'index', source: shared, index: 'last' }, index: 'first' },
          operation(),
        );
        expect(names(firstOfLast)).toEqual(['Third']);

        // filter({ hasText }) composes as a per-element Playwright filter ahead of
        // the value predicate. Inputs have no text content; the textarea's is its
        // initial content, exactly as for any other query.
        const withText = await handle.locate({ kind: 'filter', source: shared, hasText: { kind: 'string', value: 'shared', exact: false } },
          operation(),
        );
        expect(names(withText)).toEqual(['Third']);
        expect(
          await handle.locate({ kind: 'filter', source: shared, hasText: { kind: 'string', value: 'nowhere', exact: false } },
            operation(),
          ),
        ).toEqual([]);

        // A filter after a position is checked on the selected element alone:
        // the last match is the textarea, whose text content is "shared"; the
        // first is an input with no text content at all.
        const lastWithText = await handle.locate({
            kind: 'filter',
            source: { kind: 'index', source: shared, index: 'last' },
            hasText: { kind: 'string', value: 'shared', exact: false },
          },
          operation(),
        );
        expect(names(lastWithText)).toEqual(['Third']);
        expect(
          await handle.locate({
              kind: 'filter',
              source: { kind: 'index', source: shared, index: 'first' },
              hasText: { kind: 'string', value: 'shared', exact: false },
            },
            operation(),
          ),
        ).toEqual([]);
        // ... and `has` on a positional match too; a form control has no
        // descendant nodes, so nothing survives.
        expect(
          await handle.locate({ kind: 'filter', source: { kind: 'index', source: shared, index: 'last' }, has: byRole('textbox') },
            operation(),
          ),
        ).toEqual([]);

        // The ref a positional match hands back acts on that element alone.
        const [last] = await handle.locate({ kind: 'index', source: shared, index: 'last' }, operation());
        await handle.perform(last!.ref, { kind: 'fill', value: 'edited', sensitive: false }, operation());
        expect(names(await handle.locate(shared, operation()))).toEqual(['First', 'Second']);
        const edited: LocatorExpression = {
          kind: 'query',
          query: { kind: 'displayValue', value: { kind: 'string', value: 'edited', exact: true } },
        };
        expect(names(await handle.locate(edited, operation()))).toEqual(['Third']);

        // What still needs the value predicate inside Playwright's chain stays
        // unsupported, and says which compositions those are.
        const child: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } },
          scope: shared,
        };
        await expect(handle.locate(child, operation())).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: 'displayValue queries cannot scope child queries or serve as a has or hasNot filter in this engine',
        });
        await expect(
          handle.locate({ kind: 'filter', source: byRole('main'), has: shared }, operation()),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      });
    });

    it('excludes hidden twins from a visible query, for every query kind and under an index', async () => {
      const query = (
        kind: 'text' | 'label' | 'placeholder' | 'displayValue' | 'testId' | 'role',
        value: string,
        visible: boolean,
      ): LocatorExpression => ({
        kind: 'query',
        query: { kind, value: { kind: 'string', value, exact: true }, ...(visible ? { visible: true } : {}) },
      });
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/twins` }, operation());

        const twins: Array<[Parameters<typeof query>[0], string]> = [
          ['text', 'No memories yet'],
          ['label', 'Memory search'],
          ['placeholder', 'Search memory...'],
          ['displayValue', 'alpha'],
          ['testId', 'memory-empty'],
        ];
        for (const [kind, value] of twins) {
          const all = await handle.locate(query(kind, value, false), operation());
          expect(all.map((node) => node.states?.hidden === true), `${kind} without visible`).toEqual([true, false]);
          const shown = await handle.locate(query(kind, value, true), operation());
          expect(shown, `${kind} with visible`).toHaveLength(1);
          expect(shown[0]?.states?.hidden).toBeUndefined();
          expect(shown[0]?.rect?.width ?? 0).toBeGreaterThan(0);
        }

        // A role query already skips display:none; visible leaves it alone: the twin's shown
        // button, the labeled button, and the insert button below, never the hidden twin.
        expect(await handle.locate(query('role', 'button', true), operation())).toHaveLength(3);

        // A required-field marker is aria-hidden: the label names the field without it.
        const required = await handle.locate(query('label', 'Display name', false), operation());
        expect(required).toHaveLength(1);
        expect(required[0]?.name).toBe('Display name');
        // Hidden text between visible fragments is skipped too, and CSS-hidden text stays out.
        const infix = await handle.locate(query('label', 'Team name', false), operation());
        expect(infix.map((node) => node.name)).toEqual(['Team name']);
        const mixed = await handle.locate(query('label', 'Mixed', false), operation());
        expect(mixed.map((node) => node.name)).toEqual(['Mixed']);
        // Any associated label matches, as getByLabel promises: an overridden one and a second one.
        expect(await handle.locate(query('label', 'Visible label', false), operation())).toHaveLength(1);
        expect(await handle.locate(query('label', 'Second label', false), operation())).toHaveLength(1);
        expect(await handle.locate(query('label', 'First label', false), operation())).toHaveLength(1);
        // Every labelable element carries its labels: a button and a meter too, not only text fields.
        const labeledButton = await handle.locate(query('label', 'Run the check', false), operation());
        expect(labeledButton.map((node) => node.role)).toEqual(['button']);
        expect(await handle.locate(query('label', 'Score', false), operation())).toHaveLength(1);
        // The marker is still on the screen a person reads: the label's own text keeps it.
        expect(await handle.locate(query('text', 'Display name*', false), operation())).toHaveLength(1);

        // A predicate-filtered match is pinned to its element: a field inserted ahead of it
        // between locate and perform shifts every candidate index, and the fill still lands on
        // the field that matched.
        const displayName = (await handle.locate(query('label', 'Display name', false), operation()))[0]!;
        const insert = (await handle.locate(query('role', 'button', false), operation())).find(
          (node) => node.name === 'Insert a field',
        )!;
        await handle.perform(insert.ref, { kind: 'tap' }, operation());
        await handle.perform(displayName.ref, { kind: 'fill', value: 'pinned', sensitive: false }, operation());
        const after = await handle.locate(query('label', 'Display name', false), operation());
        expect(after.map((node) => node.value)).toEqual(['pinned']);
        const inserted = await handle.locate(query('label', 'Inserted', false), operation());
        expect(inserted.map((node) => node.value ?? '')).toEqual(['']);

        // A visibility: hidden twin is hidden; an aria-hidden node still paints, so it is visible.
        expect(await handle.locate(query('text', 'Decorative twin', false), operation())).toHaveLength(2);
        const decorative = await handle.locate(query('text', 'Decorative twin', true), operation());
        expect(decorative.map((node) => node.states?.hidden)).toEqual([undefined]);
        const spinner = await handle.locate(query('text', 'Decorative spinner', true), operation());
        expect(spinner.map((node) => [node.attributes?.['aria-hidden'], node.states?.hidden])).toEqual([['true', undefined]]);

        // Under an index the predicate runs before nth: first() is the first shown node, not the first node.
        const firstAny = await handle.locate({ kind: 'index', source: query('text', 'No memories yet', false), index: 'first' },
          operation(),
        );
        expect(firstAny.map((node) => node.states?.hidden)).toEqual([true]);
        const firstShown = await handle.locate({ kind: 'index', source: query('text', 'No memories yet', true), index: 'first' },
          operation(),
        );
        expect(firstShown).toHaveLength(1);
        expect(firstShown[0]?.states?.hidden).toBeUndefined();

        // The surviving ref acts on the shown element.
        const [search] = await handle.locate(query('placeholder', 'Search memory...', true), operation());
        await handle.perform(search!.ref, { kind: 'fill', value: 'launch', sensitive: false }, operation());
        const filled = await handle.locate(query('displayValue', 'launch', false), operation());
        expect(filled.map((node) => node.states?.hidden)).toEqual([undefined]);
      });
    });

    it('applies visible before an index, filter, or scope, so a hidden twin is never selected', async () => {
      const text = (value: string, visible: boolean): Extract<LocatorExpression, { kind: 'query' }> => ({
        kind: 'query',
        query: { kind: 'text', value: { kind: 'string', value, exact: true }, ...(visible ? { visible: true } : {}) },
      });
      const hidden = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.states?.hidden);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/twins` }, operation());
        const locate = (expression: LocatorExpression) => handle.locate(expression, operation());

        // The hidden paragraph comes first in document order.
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', false), index: 'first' }))).toEqual([true]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 'first' }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 0 }))).toEqual([undefined]);
        expect(await locate({ kind: 'index', source: text('Decorative twin', true), index: 1 })).toEqual([]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 'last' }))).toEqual([undefined]);

        // The reader's own state narrows inside the chain, so a twin only Playwright calls visible is never first.
        const contents = await locate({ kind: 'index', source: text('Contents twin', true), index: 'first' });
        expect(contents.map((node) => [node.attributes?.['id'], node.states?.hidden])).toEqual([['contents-shown', undefined]]);
        expect(hidden(await locate({ kind: 'index', source: text('Contents twin', false), index: 'first' }))).toEqual([true]);

        // A filter over a visible query never retains the hidden twin.
        const decorative = { kind: 'string', value: 'Decorative', exact: false } as const;
        expect(await locate({ kind: 'filter', source: text('Decorative twin', false), hasText: decorative })).toHaveLength(2);
        const filtered = await locate({ kind: 'filter', source: text('Decorative twin', true), hasText: decorative });
        expect(hidden(filtered)).toEqual([undefined]);

        // As a has-filter, only the shown twin's ancestor qualifies: the body holds both, so it still matches,
        // while a section that holds neither does not.
        const body: LocatorExpression = selectorNode('body');
        expect(await locate({ kind: 'filter', source: body, has: text('Decorative twin', true) })).toHaveLength(1);
        expect(await locate({ kind: 'filter', source: selectorNode('#live'), has: text('Decorative twin', true) })).toEqual([]);

        // As a scope, a visible test-id query drops the hidden panel before the child query runs.
        const panel = (visible: boolean): LocatorExpression => ({
          kind: 'query',
          query: { kind: 'testId', value: { kind: 'string', value: 'memory-panel', exact: true }, ...(visible ? { visible: true } : {}) },
        });
        expect(hidden(await locate({ ...text('Open', false), scope: panel(false) }))).toEqual([undefined, undefined]);
        const scoped = await locate({ ...text('Open', false), scope: panel(true) });
        expect(scoped).toHaveLength(1);
        // Both children are visible, one overriding its panel's visibility; the exclusion came from the scope.
        const panels = await locate(panel(true));
        expect(hidden(panels)).toEqual([undefined]);
        await handle.perform(scoped[0]!.ref, { kind: 'tap' }, operation());
      });
    });

    it('takes a display-value position among shown matches when the query is visible', async () => {
      const alpha = (visible: boolean): LocatorExpression => ({
        kind: 'query',
        query: { kind: 'displayValue', value: { kind: 'string', value: 'alpha', exact: true }, ...(visible ? { visible: true } : {}) },
      });
      const hidden = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.states?.hidden);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/twins` }, operation());
        const locate = (expression: LocatorExpression) => handle.locate(expression, operation());

        // The display:none control comes first in document order, so without
        // visible the first position is the hidden twin.
        expect(hidden(await locate({ kind: 'index', source: alpha(false), index: 'first' }))).toEqual([true]);
        expect(hidden(await locate({ kind: 'index', source: alpha(false), index: 1 }))).toEqual([undefined]);

        // With visible, hidden candidates leave before the value predicate and
        // its positional steps run, so every position is among shown controls.
        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 'first' }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 0 }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 'last' }))).toEqual([undefined]);
        expect(await locate({ kind: 'index', source: alpha(true), index: 1 })).toEqual([]);

        // A filter after the position runs on the shown element alone.
        const filtered = await locate({
          kind: 'filter',
          source: { kind: 'index', source: alpha(true), index: 'first' },
          hasText: { kind: 'string', value: 'nothing here', exact: false },
        });
        expect(filtered).toEqual([]);

        // The positional ref acts on the shown control, and the hidden twin keeps its value.
        const [first] = await locate({ kind: 'index', source: alpha(true), index: 'first' });
        await handle.perform(first!.ref, { kind: 'fill', value: 'launch', sensitive: false }, operation());
        expect(hidden(await locate(alpha(false)))).toEqual([true]);
        expect(
          hidden(await locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'launch', exact: true } } })),
        ).toEqual([undefined]);
      });
    });

    it('keeps a node id across observations while its element lives, and reports it stale once it is gone', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/form` }, operation());
        const first = await handle.observe({}, operation());
        const textbox = [...walk(first.root)].find((node) => node.role === 'textbox');
        expect(textbox).toBeDefined();
        await handle.perform(textbox!.ref, { kind: 'fill', value: 'fresh', sensitive: false }, operation());

        // The id is stamped on the element: a second look names the same
        // textbox by the same id, and the earlier ref still acts on it.
        const second = await handle.observe({}, operation());
        const again = [...walk(second.root)].find((node) => node.role === 'textbox');
        expect(again!.ref.id).toBe(textbox!.ref.id);
        await handle.perform(textbox!.ref, { kind: 'fill', value: 'late', sensitive: false }, operation());

        // A new document has none of the old elements: the id is gone with it.
        await handle.navigate({ url: `${app().url}/` }, operation());
        const third = await handle.observe({}, operation());
        expect([...walk(third.root)].some((node) => node.ref.id === textbox!.ref.id)).toBe(false);
        await expect(
          handle.perform(textbox!.ref, { kind: 'fill', value: 'gone', sensitive: false }, operation()),
        ).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
      });
    });

    it('reports a located ref stale once a second element matches it, and acts on neither', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/` }, operation());
        const page = surfaceOf(engine)!.page();
        await page.setContent('<script>window.taps = 0</script><button onclick="taps++">Go</button>');
        const [go] = await handle.locate(byRole('button'), operation());
        await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button onclick="taps++">Go</button>'));

        await expect(handle.perform(go!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
          code: 'NODE_STALE',
          retryable: true,
        });
        expect(await page.evaluate(() => (window as unknown as { taps: number }).taps)).toBe(0);
      });
    });

    it('reports a drag whose drop target turns ambiguous after the press as possibly committed', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/` }, operation());
        const page = surfaceOf(engine)!.page();
        await page.setContent(`
          <script>window.downs = 0</script>
          <button onmousedown="downs++; document.body.insertAdjacentHTML('beforeend', '<div role=region>Drop</div>')">Card</button>
          <div role="region">Drop</div>`);
        const [card] = await handle.locate(byRole('button'), operation());
        const [zone] = await handle.locate(byRole('region'), operation());

        await expect(
          handle.perform(card!.ref, { kind: 'dragTo', target: zone!.ref }, operation()),
        ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
        expect(await page.evaluate(() => (window as unknown as { downs: number }).downs)).toBe(1);
      });
    });

    it('mints one root id that survives navigation, and swipes the viewport when it is the target', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/form` }, operation());
        const first = await handle.observe({}, operation());
        expect(first.root.ref.id).toBe('root');
        expect(first.root.name).toBe('Fixture Form');
        // The element ids under the root are stamped in the page; the root's is the engine's.
        expect([...walk(first.root)].slice(1).every((node) => /^n\d+$/.test(node.ref.id))).toBe(true);

        // A new document stamps new numbers; the root keeps its id.
        await handle.navigate({ url: `${app().url}/` }, operation());
        const second = await handle.observe({}, operation());
        expect(second.root.ref.id).toBe('root');
        expect(second.root.name).toBe('Fixture Home');
        expect(second.location).toBe(`${app().url}/`);

        // The viewport swipe arrives as a swipe on the root, addressed from an earlier observation.
        const page = surfaceOf(engine)!.page();
        await page.setContent('<div style="height: 5000px">tall</div>');
        await handle.perform(first.root.ref, { kind: 'swipe', direction: 'down' }, operation());
        await page.waitForFunction(() => window.scrollY > 0);
        expect(await page.evaluate(() => window.scrollY)).toBe(360);
        await handle.perform(first.root.ref, { kind: 'swipe', direction: 'up', momentum: 'fast' }, operation());
        await page.waitForFunction(() => window.scrollY === 0);
      });
    });

    it('refuses to swipe a node with no box even when its child is under aim', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/` }, operation());
        const page = surfaceOf(engine)!.page();
        await page.setContent(`
          <body style="margin: 0"><ul aria-label="Feed" style="display: contents"><li style="display: block; height: 400px">Item</li></ul></body>`);
        const [feed] = await handle.locate(byRole('list'), operation());
        await expect(
          handle.perform(feed!.ref, { kind: 'swipe', direction: 'down' }, operation()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      });
    });

    it('walks through a display:contents element to the fields it lays out', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/contents` }, operation());
        const snapshot = await handle.observe({}, operation());
        const fields = [...walk(snapshot.root)].filter((node) => node.role === 'textbox').map((node) => node.name);
        expect(fields).toEqual(['Email', 'First name']);
      });
    });

    it('masks a password inside a closed shadow root in artifact screenshots', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/closed-login` }, operation());
        const snapshot = await handle.observe({}, operation());
        const nodes = [...walk(snapshot.root)];
        const user = nodes.find((node) => node.role === 'textbox' && node.name === 'User');
        const password = nodes.find((node) => node.states?.secure === true);
        expect(user?.rect).toBeDefined();
        expect(password?.rect).toBeDefined();
        await handle.perform(password!.ref, { kind: 'fill', value: 'hunter2', sensitive: true }, operation());

        const image = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
        const centre = (rect: NonNullable<SemanticNode['rect']>) =>
          [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)] as const;
        const [px, py] = centre(password!.rect!);
        const [ux, uy] = centre(user!.rect!);
        expect(image.pixelAt(px, py).slice(0, 3)).toEqual([0, 0, 0]);
        expect(image.pixelAt(ux, uy).slice(0, 3)).toEqual([255, 255, 255]);
      });
    });

    it('masks a password inside an iframe in artifact screenshots and observed pixels', async () => {
      const field = 'position:absolute;left:20px;width:160px;height:40px;border:0;padding:0;background:#f00;color:#f00';
      const frame = `<body style="margin:0"><input type="password" value="hunter2" style="${field};top:20px"><input value="plain" style="${field};top:100px"></body>`;
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app().url}/` }, operation());
        const page = surfaceOf(engine)!.page();
        await page.setContent(
          `<body style="margin:0"><iframe srcdoc='${frame}' style="position:absolute;left:0;top:0;width:400px;height:200px;border:0"></iframe></body>`,
        );
        await page.frameLocator('iframe').locator('input[type=password]').waitFor();

        const shot = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
        expect(shot.pixelAt(100, 40).slice(0, 3)).toEqual([0, 0, 0]);
        expect(shot.pixelAt(100, 120).slice(0, 3)).toEqual([255, 0, 0]);

        const observed = await handle.observe({ pixels: true }, operation());
        expect(observed.maskedRegionCount).toBeGreaterThanOrEqual(1);
        const pixels = decodePng(observed.pixels!.data);
        expect(pixels.pixelAt(100, 40).slice(0, 3)).toEqual([0, 0, 0]);
        expect(pixels.pixelAt(100, 120).slice(0, 3)).toEqual([255, 0, 0]);
      });
    });
  });
});
