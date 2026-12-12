/** Lifetimes of the compiled reader and the observation metadata it returns. */

import { chromium, type Frame, type Page } from 'playwright-core';
import { expect, it, vi, type MockInstance } from 'vitest';
import { captureDocument } from '../../src/observation.ts';
import { captureObservation } from '../../src/observation-capture.ts';
import { RefRegistry } from '../../src/refs.ts';
import { interceptDocumentReads } from '../helpers/document-reads.ts';
import { call } from '../helpers/harness.ts';
import { Published } from '../helpers/published.ts';

it('collects captured metadata while published element handles stay actionable', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<button onclick="this.textContent = \'Clicked\'">Click me</button>');
    const metadata = await page.evaluateHandle(() => [] as WeakRef<object>[]);
    interceptDocumentReads(page, async (read) => {
      const captured = await read();
      await captured.evaluate((observation, refs) => {
        refs.push(new WeakRef(observation.nodes), new WeakRef(observation.ids));
      }, metadata);
      return captured;
    });
    let nextId = 1;
    let published = new Published();
    let buttonId: string | undefined;
    for (let index = 0; index < 3; index += 1) {
      const previous = published;
      published = new Published();
      const snapshot = await captureDocument(
        {
          testIdAttribute: 'data-testid', base64Transfer: true,
          site: undefined,
          reserveIds: (count) => { const first = nextId; nextId += count; return first; },
          commit: published.commit,
        },
        page,
        { framePath: [], budget: 100, deadline: Date.now() + 10_000, signal: new AbortController().signal },
      );
      previous.dispose();
      expect(snapshot.nodeCount).toBe(2);
      buttonId = snapshot.tree.children?.find((node) => node.role === 'button')?.ref.id;
    }
    const session = await page.context().newCDPSession(page);
    await session.send('HeapProfiler.collectGarbage');
    expect(await metadata.evaluate((refs) => refs.map((ref) => ref.deref() === undefined)))
      .toEqual([true, true, true, true, true, true]);
    expect(buttonId).toBeDefined();
    await (await published.element(buttonId!)).click();
    expect(await page.getByRole('button').innerText()).toBe('Clicked');
    published.dispose();
    await metadata.dispose();
  } finally {
    await browser.close();
  }
});

/** Records reader releases on this document's host. */
function readerReleases(host: Page | Frame) {
  const releases: MockInstance<() => Promise<void>>[] = [];
  const evaluate = host.evaluateHandle.bind(host);
  vi.spyOn(host, 'evaluateHandle').mockImplementation(async (...args) => {
    const reader = await evaluate(...args);
    releases.push(vi.spyOn(reader, 'dispose'));
    return reader;
  });
  return releases;
}

/** Takes a snapshot and releases its element generation. */
async function observe(page: Page, refs: RefRegistry) {
  const { snapshot, generation } = await captureObservation(page, refs, { testIdAttribute: 'data-testid', base64Transfer: true, site: 'app.test' }, call(), undefined);
  RefRegistry.dispose(generation);
  return snapshot;
}

it('keeps the main and child readers through same-document changes during observation', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('https://app.test/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      const body = path === '/'
        ? '<button>Main button</button><iframe title="Controls" src="/child"></iframe>'
        : `<button>${path === '/child' ? 'Child button' : 'New child document'}</button>`;
      return route.fulfill({ contentType: 'text/html', body });
    });
    await page.goto('https://app.test/');
    const childFrame = page.frames()[1]!;
    const main = readerReleases(page);
    const child = readerReleases(childFrame);
    let change: 'replaceState' | 'hash' | undefined;
    for (const [host, frame] of [[page, page.mainFrame()], [childFrame, childFrame]] as const) {
      interceptDocumentReads(host, async (read) => {
        if (change !== undefined) {
          await Promise.all([
            page.waitForEvent('framenavigated', (navigated) => navigated === frame),
            host.evaluate((kind) => {
              if (kind === 'replaceState') history.replaceState(null, '', '?changed=1');
              else location.hash = 'section';
            }, change),
          ]);
        }
        return read();
      });
    }
    const refs = new RefRegistry();
    expect(JSON.stringify((await observe(page, refs)).root)).toContain('Child button');
    for (const kind of ['replaceState', 'hash'] as const) {
      change = kind;
      const snapshot = await observe(page, refs);
      const tree = JSON.stringify(snapshot.root);
      expect(tree).toContain('Main button');
      expect(tree).toContain('Child button');
      expect(snapshot.truncated).toBeUndefined();
    }
    expect(main).toHaveLength(1);
    expect(child).toHaveLength(1);
    expect(main[0]).not.toHaveBeenCalled();
    expect(child[0]).not.toHaveBeenCalled();

    change = undefined;
    await childFrame.goto('https://app.test/new-child');
    expect(child[0]).not.toHaveBeenCalled();
    const snapshot = await observe(page, refs);
    expect(JSON.stringify(snapshot.root)).toContain('New child document');
    expect(snapshot.truncated).toBeUndefined();
    expect(main).toHaveLength(1);
    expect(child).toHaveLength(2);
    expect(child[0]).toHaveBeenCalledOnce();
    expect(await observe(page, refs)).toEqual(snapshot);
    expect(child).toHaveLength(2);
  } finally {
    await browser.close();
  }
});

it('reuses readers under strict CSP, replaces them lazily after reload, and releases them on detach and close', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let label = 'First document';
    await page.route('https://app.test/', (route) => route.fulfill({
      contentType: 'text/html',
      headers: { 'content-security-policy': "default-src 'none'; script-src 'none'" },
      body: `<button>${label}</button><iframe title="Controls" srcdoc="<button>Child button</button>"></iframe>`,
    }));
    await page.goto('https://app.test/');
    const main = readerReleases(page);
    const child = readerReleases(page.frames()[1]!);
    const refs = new RefRegistry();

    const first = await observe(page, refs);
    expect(JSON.stringify(first.root)).toContain('Child button');
    expect(await observe(page, refs)).toEqual(first);
    expect(main).toHaveLength(1);
    expect(child).toHaveLength(1);
    await page.getByRole('button', { name: label }).evaluate((button) => { button.textContent = 'Updated in place'; });
    expect(JSON.stringify((await observe(page, refs)).root)).toContain('Updated in place');
    expect(main).toHaveLength(1);

    await Promise.all([
      page.waitForEvent('framedetached'),
      page.locator('iframe').evaluate((element) => element.remove()),
    ]);
    expect(child[0]).toHaveBeenCalledOnce();
    expect(main[0]).not.toHaveBeenCalled();

    label = 'Reloaded document';
    await page.reload();
    expect(main[0]).not.toHaveBeenCalled();
    const reloaded = await observe(page, refs);
    expect(main[0]).toHaveBeenCalledOnce();
    expect(JSON.stringify(reloaded.root)).toContain(label);
    expect(await observe(page, refs)).toEqual(reloaded);
    expect(main).toHaveLength(2);
    expect(main[1]).not.toHaveBeenCalled();
    await page.close();
    expect(main[1]).toHaveBeenCalledOnce();
  } finally {
    await browser.close();
  }
});
