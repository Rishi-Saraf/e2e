import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { compactJavaScript, compactPaths } from './compact-in-page.ts';

describe('compact-in-page', () => {
  it('strips comments and whitespace while preserving strings, templates, regexes, and division', () => {
    const source = [
      '/* block comment */',
      'export function run(x) {',
      '  const url = "http://example.com/*keep*/";',
      '  const re = /foo\\/\\/bar\\/\\*x\\*\\//gi;',
      '  const tpl = `line1 // keep\n  ${/* inner */ 10 / 2} /* keep */`;',
      '  const obj = { return: 8 };',
      '  const div = obj.return / 2 / 2; // trailing',
      '  return /* space */ /abc/.test(x) && url.includes("/*") && re.test("foo//bar/*x*/") && div === 2 && tpl.includes("// keep");',
      '}',
    ].join('\n');
    const compacted = compactJavaScript(source, 'sample.js');
    assert.ok(!compacted.includes('block comment'));
    assert.ok(!compacted.includes('trailing'));
    assert.ok(!compacted.includes('inner'));
    assert.ok(compacted.length < source.length);
    const fn = vm.runInNewContext(`(${compacted.replace(/^export\s+/, '')})`) as (x: string) => boolean;
    assert.equal(fn('abc'), true);
  });

  it('compacts .js files in a directory and leaves .d.ts files untouched', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-compact-in-page-'));
    try {
      const jsFile = path.join(dir, 'mod.js');
      const dtsFile = path.join(dir, 'mod.d.ts');
      const dtsOriginal = '/** Keep JSDoc */\nexport declare function fn(): number;\n';
      writeFileSync(jsFile, '/** Drop comment */\nexport function fn() {\n  return 1 + 2;\n}\n');
      writeFileSync(dtsFile, dtsOriginal);
      assert.equal(compactPaths([dir]), 1);
      const jsCompacted = readFileSync(jsFile, 'utf8');
      assert.ok(!jsCompacted.includes('Drop comment'));
      assert.equal(readFileSync(dtsFile, 'utf8'), dtsOriginal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
