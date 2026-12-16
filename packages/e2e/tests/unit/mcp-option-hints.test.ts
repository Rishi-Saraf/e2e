import { describe, expect, it } from 'vitest';
import { EngineError } from '@e2e-dev/core/engine';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { formatEngineOptionHints, translateEngineOptionHints } from '../../src/mcp/option-hints.ts';

describe('formatEngineOptionHints', () => {
  const desktop = { package: '@e2e-dev/desktop' } as const;

  it('translates boolean, numeric, and string factory option hints to valid open_session JSON', () => {
    const attach = formatEngineOptionHints(
      'quit the running copy first, or drive it with desktop({ attach: true }): otherwise the engine drives only a copy it launched',
      desktop,
      'desktop',
    );
    expect(attach).toBe(
      'quit the running copy first, or drive it with {"engine": {"package": "@e2e-dev/desktop", "options": {"attach": true}}}: otherwise the engine drives only a copy it launched',
    );
    const json = /\{.*\}/.exec(attach)![0];
    expect(JSON.parse(json)).toEqual({ engine: { package: '@e2e-dev/desktop', options: { attach: true } } });

    const quoted = formatEngineOptionHints(
      "pass desktop({ snapshot: 'interactive', maxDepth: 40, settle: false })",
      desktop,
    );
    expect(quoted).toBe(
      'pass {"engine": {"package": "@e2e-dev/desktop", "options": {"snapshot": "interactive", "maxDepth": 40, "settle": false}}}',
    );
    expect(JSON.parse(/\{.*\}/.exec(quoted)![0])).toEqual({
      engine: { package: '@e2e-dev/desktop', options: { snapshot: 'interactive', maxDepth: 40, settle: false } },
    });
  });

  it('translates shorthand keys and nested objects to valid JSON', () => {
    const maxDepth = formatEngineOptionHints(
      'it is deeper than the 25 levels a snapshot reads, which desktop({ maxDepth }) raises',
      desktop,
      'desktop',
    );
    expect(maxDepth).toBe(
      'it is deeper than the 25 levels a snapshot reads, which {"engine": {"package": "@e2e-dev/desktop", "options": {"maxDepth": "<value>"}}} raises',
    );
    expect(JSON.parse(/\{.*\}/.exec(maxDepth)![0])).toEqual({
      engine: { package: '@e2e-dev/desktop', options: { maxDepth: '<value>' } },
    });

    const nested = formatEngineOptionHints(
      'web({ connect: { cdpEndpoint } }) requires a resolver',
      { package: '@e2e-dev/web' },
      'web',
    );
    expect(nested).toBe(
      '{"engine": {"package": "@e2e-dev/web", "options": {"connect": {"cdpEndpoint": "<value>"}}}} requires a resolver',
    );
    expect(JSON.parse(/\{.*\}/.exec(nested)![0])).toEqual({
      engine: { package: '@e2e-dev/web', options: { connect: { cdpEndpoint: '<value>' } } },
    });
  });

  it('preserves explicit export names and translates multiple hints in one message', () => {
    const text = formatEngineOptionHints(
      'set web({ webMcp: true }) or web({ chromiumSandbox: false })',
      { package: '@e2e-dev/testmu/web', export: 'web' },
      'web',
    );
    expect(text).toBe(
      'set {"engine": {"package": "@e2e-dev/testmu/web", "export": "web", "options": {"webMcp": true}}} or {"engine": {"package": "@e2e-dev/testmu/web", "export": "web", "options": {"chromiumSandbox": false}}}',
    );
  });

  it('leaves unrelated calls, member accesses, empty objects, invalid JSON numbers, and unsupported escapes untouched', () => {
    expect(formatEngineOptionHints('other({ attach: true })', desktop, 'desktop')).toBe('other({ attach: true })');
    expect(formatEngineOptionHints('config.desktop({ attach: true })', desktop, 'desktop')).toBe('config.desktop({ attach: true })');
    expect(formatEngineOptionHints('desktop({})', desktop, 'desktop')).toBe('desktop({})');
    expect(formatEngineOptionHints('desktop({ fn: () => 1 })', desktop, 'desktop')).toBe('desktop({ fn: () => 1 })');
    expect(formatEngineOptionHints('desktop({ maxDepth: 01 })', desktop, 'desktop')).toBe('desktop({ maxDepth: 01 })');
    expect(formatEngineOptionHints("desktop({ label: 'a\\x20b' })", desktop, 'desktop')).toBe("desktop({ label: 'a\\x20b' })");
    expect(formatEngineOptionHints("desktop({ label: 'a\\u{20}b' })", desktop, 'desktop')).toBe("desktop({ label: 'a\\u{20}b' })");
  });

  it('leaves quoted locator text and echoed option values untouched while translating genuine hints', () => {
    expect(
      formatEngineOptionHints('LOCATOR_NOT_FOUND: getByText("web({ webMcp: true })") matched 0 nodes', { package: '@e2e-dev/web' }, 'web'),
    ).toBe('LOCATOR_NOT_FOUND: getByText("web({ webMcp: true })") matched 0 nodes');

    expect(
      formatEngineOptionHints(
        'desktop({ snapshot }) must be \'full\' or \'interactive\', got "desktop({ attach: true })"',
        desktop,
        'desktop',
      ),
    ).toBe(
      '{"engine": {"package": "@e2e-dev/desktop", "options": {"snapshot": "<value>"}}} must be \'full\' or \'interactive\', got "desktop({ attach: true })"',
    );

    expect(
      formatEngineOptionHints(
        'the shortcut\'s menu item "Edit › Bold" is disabled; open with desktop({ physicalInput: true })',
        desktop,
        'desktop',
      ),
    ).toBe(
      'the shortcut\'s menu item "Edit › Bold" is disabled; open with {"engine": {"package": "@e2e-dev/desktop", "options": {"physicalInput": true}}}',
    );
  });

  it('decodes standard string escapes and scientific numbers faithfully into valid JSON', () => {
    const escaped = formatEngineOptionHints(
      'kiosk({ workspace: "D:\\\\Apps\\u0020and\\u0020Tools", waitMs: 1e3 })',
      { package: 'kiosk-engine' },
      'kiosk',
    );
    expect(JSON.parse(escaped)).toEqual({
      engine: { package: 'kiosk-engine', options: { workspace: 'D:\\Apps and Tools', waitMs: 1000 } },
    });
  });
});

describe('translateEngineOptionHints', () => {
  it('preserves category, code, retryability, and details when translating an error', () => {
    const original = new EngineError(
      'NOT_ACTIONABLE',
      'Select All sent to an app in the background selects nothing; use fill(), or set desktop({ physicalInput: true })',
      { retryable: false },
    );
    const translated = translateEngineOptionHints(original, { package: '@e2e-dev/desktop' }, 'desktop');
    expect(translated).toMatchObject({
      category: 'test',
      code: 'ACTION_FAILED',
      retryable: false,
      message: 'Select All sent to an app in the background selects nothing; use fill(), or set {"engine": {"package": "@e2e-dev/desktop", "options": {"physicalInput": true}}}',
    });

    const withDetails = new ConfigurationError('INVALID_CONFIG', 'check desktop({ attach: true })', {
      details: { locator: 'getByRole("button")' },
    });
    expect(translateEngineOptionHints(withDetails, { package: '@e2e-dev/desktop' }, 'desktop')).toMatchObject({
      category: 'configuration',
      code: 'INVALID_CONFIG',
      details: { locator: 'getByRole("button")' },
    });
  });

  it('returns the original error untouched when no option hint matches', () => {
    const original = new ConfigurationError('INVALID_CONFIG', 'missing bundleId');
    expect(translateEngineOptionHints(original, { package: '@e2e-dev/desktop' }, 'desktop')).toBe(original);
  });
});
