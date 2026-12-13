/** `AttemptVerdict`: what a running attempt's `testInfo.status` and `errors` read as failures land. */

import { describe, expect, it } from 'vitest';
import { serializeError, TestError, TestTimeoutError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { AttemptVerdict } from '../../src/run/attempt-verdict.ts';
import type { CaughtRuntimeSkip } from '../../src/internal/skip.ts';

function verdict(options: { interrupted?: boolean; expectedFailure?: string; redact?: (text: string) => string } = {}): AttemptVerdict {
  return new AttemptVerdict({
    expectedFailure: options.expectedFailure,
    interrupted: () => options.interrupted ?? false,
    serialize: (error, phase) => serializeError(error, { phase, redact: options.redact }),
  });
}

/** `error` with `text` in its message and its stack. */
function quoting(text: string): TestError {
  const error = new TestError('ASSERTION_FAILED', `saw ${text}`);
  error.stack = `TestError: saw ${text}\n    at test (tests/a.e2e.ts:1:1)`;
  return error;
}

describe('AttemptVerdict', () => {
  it('has no status while the body runs, and passes once it settles', () => {
    const attempt = verdict();
    expect(attempt.status()).toBeUndefined();
    expect(attempt.settle()).toBe('passed');
    expect(attempt.status()).toBe('passed');
    expect(attempt.errors()).toEqual([]);
  });

  it('keeps the first failure as the verdict and the later ones beside it', () => {
    const attempt = verdict();
    expect(attempt.fail(new TestError('ASSERTION_FAILED', 'first'), 'body').primary).toBe(true);
    expect(attempt.status()).toBe('failed');
    expect(attempt.fail(new Error('second'), 'afterEach').primary).toBe(false);
    expect(attempt.errors().map((error) => [error.code, error.phase])).toEqual([
      ['ASSERTION_FAILED', 'body'],
      ['ERROR', 'afterEach'],
    ]);
  });

  it('turns a settled pass into a failure when teardown fails', () => {
    const attempt = verdict();
    expect(attempt.settle()).toBe('passed');
    attempt.fail(new Error('afterEach boom'), 'afterEach');
    expect(attempt.status()).toBe('failed');
    expect(attempt.serializedFailure()).toMatchObject({ code: 'ERROR', phase: 'afterEach' });
  });

  it('classifies timeouts, interrupts, and skips', () => {
    const timedOut = verdict();
    timedOut.timeOut();
    timedOut.fail(new TestTimeoutError('test timed out'), 'body');
    expect(timedOut.status()).toBe('timed-out');

    const interrupted = verdict({ interrupted: true });
    interrupted.fail(new Error('stopped'), 'body');
    expect(interrupted.status()).toBe('interrupted');

    const skipped = verdict();
    const skip: CaughtRuntimeSkip = { reason: 'not today', cause: 'explicit' };
    skipped.skip(skip);
    expect(skipped.status()).toBe('skipped');
    expect(skipped.skipped).toBe(skip);
  });

  it('keeps the status it finished with when an interrupt lands after the attempt ended', () => {
    let interrupted = false;
    const attempt = new AttemptVerdict({
      expectedFailure: undefined,
      interrupted: () => interrupted,
      serialize: (error, phase) => serializeError(error, { phase }),
    });
    attempt.fail(new Error('broke'), 'body');
    expect(attempt.finish()).toBe('failed');
    interrupted = true;
    expect(attempt.status()).toBe('failed');
    expect(attempt.finish()).toBe('failed');
  });

  it('notes a failure landing after finish beside the verdict instead of making it one', () => {
    const attempt = verdict();
    expect(attempt.finish()).toBe('passed');
    expect(attempt.fail(new Error('late'), 'cleanup').primary).toBe(false);
    expect(attempt.status()).toBe('passed');
    expect(attempt.error()).toBeUndefined();
    expect(attempt.errors().map((error) => error.phase)).toEqual(['cleanup']);
  });

  it('keeps the first expected-failure reason', () => {
    const attempt = verdict({ expectedFailure: 'from the option' });
    attempt.expectFailure('from test.fail');
    expect(attempt.expectedFailure).toBe('from the option');
    const marked = verdict();
    marked.expectFailure('first');
    marked.expectFailure('second');
    expect(marked.expectedFailure).toBe('first');
  });

  it('notes an error without making it the verdict', () => {
    const attempt = verdict();
    expect(attempt.note(new Error('soft'), 'body')).toMatchObject({ code: 'ERROR', phase: 'body' });
    expect(attempt.failure).toBeUndefined();
    expect(attempt.settle()).toBe('passed');
    expect(attempt.errors()).toHaveLength(1);
    expect(attempt.error()).toBeUndefined();
  });

  it('names only the verdict as its error', () => {
    const attempt = verdict();
    attempt.note(new Error('cleanup boom'), 'cleanup');
    attempt.fail(new TestError('ASSERTION_FAILED', 'body'), 'body');
    expect(attempt.error()).toMatchObject({ code: 'ASSERTION_FAILED', phase: 'body' });
    expect(attempt.errors().map((error) => error.phase)).toEqual(['body', 'cleanup']);
  });

  it('redacts an escape-split key whole in testInfo.error and testInfo.errors, message and stack', () => {
    const key = 'sk-proj-ABCDEFGHIJKLMNOPQRST';
    const ledger = new SecretLedger([['PREFIX', 'sk-proj-']], { revision: 0, values: () => [], providerKeys: () => [['OPENAI_API_KEY', key]] });
    const attempt = verdict({ redact: ledger.redact });
    // A configured value starts the first; none starts the second.
    attempt.fail(quoting('sk-proj-ABCDEFG\u001b[32mHIJKLMNOPQRST'), 'body');
    attempt.fail(quoting('sk-pro\u001b[32mj-ABCDEFGHIJKLMNOPQRST'), 'afterEach');
    const expected = { message: 'saw <secret:OPENAI_API_KEY>', stack: 'TestError: saw <secret:OPENAI_API_KEY>\n    at test (tests/a.e2e.ts:1:1)' };
    expect(attempt.error()).toMatchObject(expected);
    expect(attempt.errors()).toMatchObject([expected, expected]);
    expect(JSON.stringify(attempt.errors())).not.toContain('HIJKLMNOPQRST');
  });

  it('redacts a provider key the test exported after the verdict formed', () => {
    const key = 'sk-verdict-late-Zq81xK2mWv7Lr9Tn4Hc6';
    const attempt = verdict({ redact: processSecrets.redact });
    const previous = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = key;
    try {
      attempt.fail(new TestError('ASSERTION_FAILED', `saw ${key}`), 'body');
      attempt.fail(new TestError('ASSERTION_FAILED', `saw ${key} again`), 'afterEach');
      expect(attempt.errors().map((error) => error.message)).toEqual(['saw <secret:OPENAI_API_KEY>', 'saw <secret:OPENAI_API_KEY> again']);
    } finally {
      if (previous === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = previous;
    }
  });
});
