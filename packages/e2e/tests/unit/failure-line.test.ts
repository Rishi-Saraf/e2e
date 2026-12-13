import { describe, expect, it } from 'vitest';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { failureLine } from '../../src/report/format.ts';

describe('failureLine', () => {
  it('redacts a key that stripping a terminal escape out of its middle would reassemble', () => {
    const key = 'sk-failure-line-4c8e1a9b7d2f6035';
    registerProviderKey('failure-line.key', key);
    const split = `${key.slice(0, 12)}\u001b[31m${key.slice(12)}`;

    const line = failureLine({ code: 'CONFIG_INVALID', message: `rejected ${split}` });

    expect(line).toBe('CONFIG_INVALID: rejected <secret:failure-line.key>\n');
  });
});
