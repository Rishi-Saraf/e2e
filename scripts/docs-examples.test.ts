import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exampleFiles, unmappedExamples } from './docs-examples.ts';

describe('exampleFiles', () => {
  it('names the example files the docs and skill show, so the check has files to cover', () => {
    const files = exampleFiles();
    // Regression: these are the files a page shows; the map in
    // check-docs-examples.ts must cover them.
    assert.ok(files.includes('docs/examples/web/browser-provider.ts'), files.join(', '));
    assert.ok(files.includes('docs/examples/skill/e2e.setup.config.ts'), files.join(', '));
    assert.ok(files.includes('docs/examples/javascript/e2e.config.js'), files.join(', '));
  });
});

describe('unmappedExamples', () => {
  it('reports a new example the map was not updated for', () => {
    // The failure the hand-kept map let slip: an example added without a page.
    const map = exampleFiles().filter((file) => file !== 'docs/examples/web/browser-provider.ts');
    assert.deepEqual(unmappedExamples(map), ['docs/examples/web/browser-provider.ts']);
  });
});
