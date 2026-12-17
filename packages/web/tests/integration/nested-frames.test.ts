/**
 * A `frameLocator` chain resolves each frame inside the one before it: the
 * inner selector is looked up in the outer frame's document, never in the
 * page, so validation and Playwright's own `frameLocator` chain agree. A
 * located node's box is in the top-level viewport, as the contract asks,
 * clipped by every frame around it the way the observed tree's boxes are.
 */

import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { surfaceOf, web } from '../../src/index.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

/** Escapes HTML for a double-quoted attribute value, so a document can carry a nested `srcdoc`. */
function attribute(html: string): string {
  return html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/** Wraps `source` in `frame` scopes, outermost first, as a `browser.frameLocator` chain does. */
function withinFrames(selectors: readonly string[], source: LocatorExpression): LocatorExpression {
  return selectors.reduceRight<LocatorExpression>(
    (inner, selector) => ({ kind: 'custom', type: 'frame', value: selector, source: inner }),
    source,
  );
}

const TWIN_FRAME = '<iframe class="twin" title="twin" srcdoc="<p>twin</p>"></iframe>';
const DEEP_DOCUMENT = '<button>Deep button</button>';
const INNER_DOCUMENT =
  '<button onclick="this.textContent = \'Inner clicked\'">Inner button</button>' +
  `<iframe id="deep" title="deep" srcdoc="${attribute(DEEP_DOCUMENT)}"></iframe>`;
const OUTER_DOCUMENT =
  `<h2>Outer</h2><iframe id="inner" title="inner" style="border:7px solid;padding:5px" srcdoc="${attribute(INNER_DOCUMENT)}"></iframe>` +
  TWIN_FRAME +
  TWIN_FRAME;
const HOST_DOCUMENT =
  '<h1>Host</h1><iframe id="aside" title="aside" srcdoc="<p>aside</p>"></iframe>' +
  TWIN_FRAME +
  `<iframe id="outer" title="outer" srcdoc="${attribute(OUTER_DOCUMENT)}"></iframe>`;

/** A role query for the one button named `name`. */
function buttonNamed(name: string): LocatorExpression {
  return {
    kind: 'query',
    query: {
      kind: 'role',
      value: { kind: 'string', value: 'button', exact: true },
      name: { kind: 'string', value: name, exact: true },
    },
  };
}

/** The first node named `name` in the tree under `node`. */
function nodeNamed(node: SemanticNode, name: string): SemanticNode | undefined {
  if (node.name === name) return node;
  for (const child of node.children ?? []) {
    const found = nodeNamed(child, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

// The inner frame starts 190px into an outer frame 200px wide, so the outer
// frame shows its first 10px: a strip of "Cut" and nothing of "Gone".
const CLIPPED_INNER_DOCUMENT =
  '<body style="margin:0">' +
  '<button style="position:absolute;left:0;top:0;width:40px;height:20px">Cut</button>' +
  '<button style="position:absolute;left:50px;top:0;width:40px;height:20px">Gone</button>';
const CLIPPED_OUTER_DOCUMENT =
  '<body style="margin:0;overflow:hidden">' +
  `<iframe id="inner" title="inner" style="position:absolute;left:190px;top:10px;width:100px;height:80px;border:0" srcdoc="${attribute(CLIPPED_INNER_DOCUMENT)}"></iframe>`;
const CLIPPED_HOST_DOCUMENT =
  '<body style="margin:0">' +
  `<iframe id="outer" title="outer" style="width:200px;height:120px;border:0" srcdoc="${attribute(CLIPPED_OUTER_DOCUMENT)}"></iframe>`;

const INNER_BUTTON = buttonNamed('Inner button');
const DEEP_BUTTON = buttonNamed('Deep button');

describe('nested frame locators', () => {
  const engine = web({});
  let worker: WebWorker;
  let opened: OpenedHandle;
  let handle: PlaywrightSurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });
  let page: Page;

  beforeAll(async () => {
    ({ worker } = await startWorker(engine, { app: appAt(undefined) }));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    page = surfaceOf(handle)!.page();
    await page.setContent(HOST_DOCUMENT);
    await page
      .frameLocator('#outer')
      .frameLocator('#inner')
      .frameLocator('#deep')
      .getByRole('button', { name: 'Deep button' })
      .waitFor();
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('resolves a two-level chain and taps inside the innermost frame', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner'], INNER_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Inner button']);
    await handle.perform(matches[0]!.ref, { kind: 'tap' }, operation);
    expect(await page.frameLocator('#outer').frameLocator('#inner').getByRole('button').innerText()).toBe('Inner clicked');
  });

  it('reports a located node\'s box in the top-level viewport, past each frame\'s border and padding', async () => {
    // The inner document's one button, whatever an earlier test renamed it to.
    const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };
    const [node] = await handle.locate(withinFrames(['#outer', '#inner'], button), operation);
    // Playwright's own box for the same element, measured through both frames' borders and padding.
    const expected = (await page.frameLocator('#outer').frameLocator('#inner').getByRole('button').boundingBox())!;
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(node!.rect![key]).toBeCloseTo(expected[key], 3);
  });

  it('resolves a three-level chain, counting the last frame inside the second', async () => {
    const matches = await handle.locate(withinFrames(['#outer', '#inner', '#deep'], DEEP_BUTTON), operation);
    expect(matches.map((node) => node.name)).toEqual(['Deep button']);
    await expect(handle.locate(withinFrames(['#outer', '#deep'], DEEP_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches #deep',
    });
  });

  it('names the inner selector when the outer frame holds no such frame, even though the page does', async () => {
    await expect(handle.locate(withinFrames(['#outer', '#aside'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_NOT_FOUND',
      message: 'no frame matches #aside',
      retryable: true,
    });
  });

  it('reports two matching frames inside the outer document as ambiguous, though the page holds one', async () => {
    expect(await page.locator('.twin').count()).toBe(1);
    await expect(handle.locate(withinFrames(['#outer', '.twin'], INNER_BUTTON), operation)).rejects.toMatchObject({
      code: 'FRAME_AMBIGUOUS',
      message: '2 frames match .twin',
      retryable: false,
    });
  });

  describe('in a frame the outer frame clips', () => {
    const within = (name: string): LocatorExpression => withinFrames(['#outer', '#inner'], buttonNamed(name));

    beforeAll(async () => {
      await page.setContent(CLIPPED_HOST_DOCUMENT);
      await page.frameLocator('#outer').frameLocator('#inner').getByRole('button', { name: 'Gone' }).waitFor();
    });

    it('clips a located box to the part the outer frame shows, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Cut'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Cut');
      expect(located!.rect).toEqual({ x: 190, y: 10, width: 10, height: 20 });
      expect(located!.rect).toEqual(observed!.rect);
      expect(located!.origin).toEqual(observed!.origin);
    });

    it('gives a located node the outer frame hides no box, as the observed tree does', async () => {
      const [located] = await handle.locate(within('Gone'), operation);
      const observed = nodeNamed((await handle.observe({}, operation)).root, 'Gone');
      expect(observed).toBeDefined();
      expect(observed!.rect).toBeUndefined();
      expect(located!.name).toBe('Gone');
      expect(located!.rect).toBeUndefined();
    });
  });
});
