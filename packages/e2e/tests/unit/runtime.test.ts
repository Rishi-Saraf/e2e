import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_NODE_RANGE, unsupportedRuntimeMessage } from '../../src/internal/runtime.ts';

describe('unsupportedRuntimeMessage', () => {
  it('mirrors the engines field of every published package', () => {
    const packages = new URL('../../../', import.meta.url);
    for (const dir of readdirSync(packages).filter((name) => existsSync(new URL(`${name}/package.json`, packages)))) {
      const manifest = JSON.parse(readFileSync(new URL(`${dir}/package.json`, packages), 'utf8')) as { name: string; engines: { node: string } };
      expect({ name: manifest.name, node: manifest.engines.node }).toEqual({ name: manifest.name, node: SUPPORTED_NODE_RANGE });
    }
  });

  it.each(['v22.22.3', '24.8.0', '25.0.0'])('accepts Node.js %s', (version) => {
    expect(unsupportedRuntimeMessage({ node: version })).toBeUndefined();
  });

  it.each(['22.22.2', '23.11.1', '24.7.0'])('refuses Node.js %s', (version) => {
    expect(unsupportedRuntimeMessage({ node: version })).toBeDefined();
  });

  it('accepts supported Bun even when it reports unsupported Node.js', () => {
    expect(unsupportedRuntimeMessage({ node: '22.12.0', bun: '1.4.3' })).toBeUndefined();
  });

  it('refuses older Bun even when it reports supported Node.js', () => {
    expect(unsupportedRuntimeMessage({ node: '26.3.0', bun: '1.4.2' })).toContain('e2e requires Bun 1.4.3 or newer');
  });

  it('refuses Deno even when it reports supported Node.js', () => {
    expect(unsupportedRuntimeMessage({ node: '26.3.0', deno: '2.9.4' })).toContain('Deno 2.9.4');
  });
});
