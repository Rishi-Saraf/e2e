import { describe, expect, it } from 'vitest';

import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';

const KNOWN = ['timeout', 'interval', 'maxModelCalls', 'vision'];

describe('rejectUnknownOptions', () => {
  it('accepts an absent bag and one made of known keys only', () => {
    expect(() => rejectUnknownOptions('agent.waitFor', undefined, KNOWN)).not.toThrow();
    expect(() => rejectUnknownOptions('agent.waitFor', { timeout: 1, interval: 100 }, KNOWN)).not.toThrow();
  });

  it('lists every unknown key and suggests the renamed duration', () => {
    expect(() => rejectUnknownOptions('longPress', { durationMs: 900, force: true }, ['timeout', 'duration'])).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGUMENT',
        message: 'longPress options has no keys "durationMs" (now "duration"), "force"; it takes timeout, duration',
      }),
    );
  });

  it('rejects a bag that is not a plain object', () => {
    expect(() => rejectUnknownOptions('agent.assert', new Date(), KNOWN)).toThrow(TestError);
  });

  it('sees a non-enumerable unknown key', () => {
    const options = Object.defineProperty({ timeout: 1 }, 'force', { value: true });
    expect(() => rejectUnknownOptions('agent.assert', options, KNOWN)).toThrow(
      expect.objectContaining({ message: 'agent.assert options has no key "force"; it takes timeout, interval, maxModelCalls, vision' }),
    );
  });

  it('throws the code the caller names', () => {
    expect(() => rejectUnknownOptions('filter', { hasNotText: 'Paid' }, ['hasText', 'has', 'hasNot'], 'INVALID_LOCATOR')).toThrow(
      expect.objectContaining({ code: 'INVALID_LOCATOR' }),
    );
    expect(() => rejectUnknownOptions('filter', null as never, ['hasText', 'has', 'hasNot'], 'INVALID_LOCATOR')).toThrow(
      expect.objectContaining({ code: 'INVALID_LOCATOR' }),
    );
  });
});
