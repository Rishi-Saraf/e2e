/** An iframe inside a form whose control is named `children` still gets a selector that reaches it. */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { captureDocument } from '../../src/observation.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});

afterAll(async () => {
  await browser.close();
});

it('builds the iframe frame selector from the form element children, not its named control', async () => {
  await page.setContent(`
    <form>
      <input name="children">
      <iframe srcdoc="<!doctype html><button>Go</button>"></iframe>
    </form>
  `);
  let nextId = 1;
  const published = new Published();
  const { tree } = await captureDocument(
    {
      testIdAttribute: 'data-testid', base64Transfer: true, site: undefined,
      reserveIds: (count) => { const first = nextId; nextId += count; return first; },
      commit: published.commit,
    },
    page,
    { framePath: [], budget: 200, deadline: Date.now() + 10_000, signal: new AbortController().signal },
  );
  published.dispose();
  const nodes: SemanticNode[] = [];
  const walk = (node: SemanticNode) => { nodes.push(node); for (const child of node.children ?? []) walk(child); };
  walk(tree);
  const button = nodes.find((node) => node.role === 'button' && node.name === 'Go');
  expect(button?.framePath).toEqual([expect.stringMatching(/iframe:nth-child\(2\)$/)]);
});
