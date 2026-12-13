import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyError,
  combineExitCodes,
  ConfigurationError,
  E2EError,
  exitCodeForCategory,
  InfrastructureError,
  messageWithCauses,
  redactErrorDetails,
  redactRecordedText,
  redactSerializedError,
  sanitizeRecordedText,
  sanitizeText,
  setErrorRedactor,
  serializeError,
  TestError,
  translateEngineError,
  translateProvisioningError,
  truncateUtf8,
} from '@e2e-dev/core/lib/internal/errors';
import { EngineError } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger, type SecretList } from '@e2e-dev/core/lib/internal/redact';

describe('translateProvisioningError', () => {
  it('never yields a test error: an engine error of any code is infrastructure', () => {
    const stale = translateProvisioningError(
      new EngineError('NODE_STALE', 'ref gone', { retryable: true }),
      ' while preparing',
    );
    expect(stale.category).toBe('infrastructure');
    expect(stale.code).toBe('ENGINE_FAILURE');
    expect(stale.message).toBe('ref gone while preparing');
    const plain = translateProvisioningError(new Error('download failed'), ' while preparing');
    expect(plain.category).toBe('infrastructure');
    expect(plain.message).toBe('download failed while preparing');
  });

  it('keeps a cancellation a cancellation', () => {
    const cancelled = translateProvisioningError(
      new EngineError('CANCELLED', 'browser install cancelled', { retryable: false }),
    );
    expect(cancelled.category).toBe('infrastructure');
    expect(cancelled.code).toBe('CANCELLED');
    expect(cancelled.message).toBe('browser install cancelled');
  });

  it('keeps the category of a harness-classified error', () => {
    const config = translateProvisioningError(new ConfigurationError('INVALID_CONFIG', 'no such browser'));
    expect(config.category).toBe('configuration');
    const infra = translateProvisioningError(new InfrastructureError('BROWSER_INSTALL_FAILED', 'exit 1'));
    expect(infra.code).toBe('BROWSER_INSTALL_FAILED');
  });
});

describe('translateEngineError', () => {
  it('keeps the code of a runner error from another module copy', () => {
    const foreign = new TestError('INVALID_LOCATOR', 'bad selector');
    Object.setPrototypeOf(foreign, Error.prototype);
    expect(foreign instanceof E2EError).toBe(false);
    const translated = translateEngineError(foreign);
    expect(translated).toBeInstanceOf(E2EError);
    expect(translated).toMatchObject({ category: 'test', code: 'INVALID_LOCATOR', message: 'bad selector' });
  });
});

describe('exit code mapping', () => {
  it('maps categories', () => {
    expect(exitCodeForCategory('test')).toBe(1);
    expect(exitCodeForCategory('configuration')).toBe(2);
    expect(exitCodeForCategory('infrastructure')).toBe(3);
    expect(exitCodeForCategory('internal')).toBe(4);
    expect(exitCodeForCategory('interrupted')).toBe(130);
  });

  it('combines with precedence 130 > 4 > 3 > 2 > 1 > 0', () => {
    expect(combineExitCodes([0, 1, 2])).toBe(2);
    expect(combineExitCodes([1, 3])).toBe(3);
    expect(combineExitCodes([4, 3, 130])).toBe(130);
    expect(combineExitCodes([0])).toBe(0);
    expect(combineExitCodes([])).toBe(0);
  });
});

describe('classifyError', () => {
  it('wraps unknown errors as test failures', () => {
    expect(classifyError(new Error('nope')).category).toBe('test');
    expect(classifyError('string failure').category).toBe('test');
  });

  it('appends the cause chain to a plain error, the way fetch reports a refused connection', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), { code: 'ECONNREFUSED' });
    expect(classifyError(new TypeError('fetch failed', { cause: refused })).message).toBe(
      'fetch failed: connect ECONNREFUSED 127.0.0.1:3000',
    );
    // Node reports a dual-stack failure as an aggregate whose members carry the detail.
    const aggregate = new AggregateError(
      [Object.assign(new Error(''), { code: 'ECONNREFUSED' }), new Error('connect ECONNREFUSED ::1:3000')],
      '',
    );
    expect(classifyError(new TypeError('fetch failed', { cause: aggregate })).message).toBe(
      'fetch failed: ECONNREFUSED; connect ECONNREFUSED ::1:3000',
    );
    expect(messageWithCauses(new Error('same', { cause: new Error('same') }))).toBe('same');
    expect(messageWithCauses(new Error('outer', { cause: 'text' }))).toBe('outer: text');
    const deep = new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: new Error('d', { cause: new Error('e') }) }) }) });
    expect(messageWithCauses(deep)).toBe('a: b: c: d');
  });

  it('applies the canonical driver mapping to EngineErrors from any surface', () => {
    const failure = classifyError(
      new EngineError('ENGINE_FAILURE', 'engine died', { retryable: false }),
    );
    expect(failure.category).toBe('infrastructure');
    expect(failure.code).toBe('ENGINE_FAILURE');

    const unsupported = classifyError(
      new EngineError('UNSUPPORTED_CAPABILITY', 'no video', { retryable: false }),
    );
    expect(unsupported.category).toBe('configuration');
    expect(unsupported.code).toBe('UNSUPPORTED_CAPABILITY');

    const cancelled = classifyError(new EngineError('CANCELLED', 'stop', { retryable: false }));
    expect(cancelled.category).toBe('infrastructure');
    expect(cancelled.code).toBe('CANCELLED');

    const invalidState = classifyError(
      new EngineError('INVALID_STATE', 'nothing open', { retryable: false }),
    );
    expect(invalidState.category).toBe('test');
    expect(invalidState.code).toBe('APP_NOT_OPEN');
  });
});

describe('serializeError', () => {
  it('produces the bounded report shape', () => {
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected x'), {
      phase: 'body',
    });
    expect(serialized).toMatchObject({
      category: 'test',
      code: 'ASSERTION_FAILED',
      message: 'expected x',
      retryable: false,
      phase: 'body',
    });
  });

  it('strips control characters and ANSI colors from messages', () => {
    const serialized = serializeError(new ConfigurationError('X', 'a\u0007b\u0001c'));
    expect(serialized.message).toBe('a\uFFFDb\uFFFDc');
    const colored = serializeError(new ConfigurationError('X', '\u001b[1m\u001b[31mUnauthenticated\u001b[0m request'));
    expect(colored.message).toBe('Unauthenticated request');
  });

  it('keeps carriage returns in the message, the stack, and the details', () => {
    const error = new TestError('ASSERTION_FAILED', 'line one\r\nline two', { details: { observed: 'a\r\nb' } });
    error.stack = 'TestError: line one\r\nline two\r\n    at test (tests/a.e2e.ts:1:1)';
    const serialized = serializeError(error);
    expect(serialized.message).toBe('line one\r\nline two');
    expect(serialized.stack).toBe('TestError: line one\r\nline two\r\n    at test (tests/a.e2e.ts:1:1)');
    expect(serialized.details).toEqual({ observed: 'a\r\nb' });
  });
});

describe('sanitizeText', () => {
  it('replaces C0, DEL, and C1 controls, keeps tabs and newlines, and leaves non-BMP text intact', () => {
    expect(sanitizeText('a\u0000b\u007fc\u0085d')).toBe('a\uFFFDb\uFFFDc\uFFFDd');
    expect(sanitizeText('\u0001\u0001')).toBe('\uFFFD\uFFFD');
    expect(sanitizeText('a\tb\nc')).toBe('a\tb\nc');
    expect(sanitizeText('ok 😀 fine')).toBe('ok 😀 fine');
  });

  it('replaces carriage returns; sanitizeRecordedText keeps the one in a \\r\\n', () => {
    expect(sanitizeText('a\r\nb')).toBe('a\uFFFD\nb');
    expect(sanitizeRecordedText('a\r\nb\u0007\u000c\u000e\u001b[31mc')).toBe('a\r\nb\uFFFD\uFFFD\uFFFDc');
    expect(sanitizeRecordedText('failed\rpassed\r\r\nend\r')).toBe('failed\uFFFDpassed\uFFFD\r\nend\uFFFD');
  });
});

describe('truncateUtf8', () => {
  it('never splits a four-byte code point and honors a zero budget', () => {
    expect(truncateUtf8('a😀b', 4)).toBe('a'); // 😀 is 4 bytes; 1 + 4 > 4
    expect(truncateUtf8('a😀b', 5)).toBe('a😀');
    expect(truncateUtf8('a😀b', 0)).toBe('');
  });
});

describe('error details', () => {
  it('carries structured details onto the serialized error, bounded and sanitized, and drops empty ones', () => {
    const error = new TestError('ASSERTION_FAILED', 'nope', {
      details: { expected: 'a', observed: 'b\u0007 red', name: '', locator: 'x'.repeat(5000), matches: 3 },
    });
    const serialized = serializeError(error);
    expect(serialized.details).toEqual({ expected: 'a', observed: 'b\uFFFD red', locator: 'x'.repeat(2048), matches: 3 });
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope', { details: { name: '' } })).details).toBeUndefined();
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope')).details).toBeUndefined();
  });

  it('keeps the details of an error classified from another module copy, and drops a shape it does not know', () => {
    const foreign = new TestError('LOCATOR_NOT_FOUND', 'gone', { details: { role: 'button', waitedMs: 300 } });
    Object.setPrototypeOf(foreign, Error.prototype);
    expect(foreign instanceof E2EError).toBe(false);
    expect(classifyError(foreign).details).toEqual({ role: 'button', waitedMs: 300 });
    const odd = new TestError('LOCATOR_NOT_FOUND', 'gone', { details: { waitedMs: 'soon' } as never });
    Object.setPrototypeOf(odd, Error.prototype);
    expect(classifyError(odd).details).toBeUndefined();
  });

  it('redacts secret values from the message, the details, and the stack when given a redactor', () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '<secret:password>');
    const error = new TestError('ASSERTION_FAILED', 'expected hunter2', { details: { observed: 'value "hunter2"', matches: 1 } });
    const serialized = serializeError(error, { redact });
    expect(serialized.message).toBe('expected <secret:password>');
    expect(serialized.details).toEqual({ observed: 'value "<secret:password>"', matches: 1 });
    expect(serialized.stack).toContain('expected <secret:password>');
    expect(serialized.stack).not.toContain('hunter2');
  });

  it('names the test line a failure unwound through when given the project root', () => {
    const projectRoot = process.cwd();
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'nope'), { projectRoot });
    expect(serialized.source?.file).toBe('tests/unit/errors.test.ts');
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope')).source).toBeUndefined();
  });
});

/** A ledger with `own` values and provider keys `keys` beside them, as a session's is. */
function ledgerWith(own: SecretList, keys: SecretList = []): SecretLedger {
  return new SecretLedger(own, { revision: 0, values: () => [], providerKeys: () => keys });
}

const KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRST';
/** `KEY` cut by a color code, with `sk-proj-`, a shorter configured value, starting it. */
const SPLIT_KEY = 'sk-proj-ABCDEFG\u001b[32mHIJKLMNOPQRST';
const overlapping = (): SecretLedger => ledgerWith([['PREFIX', 'sk-proj-']], [['OPENAI_API_KEY', KEY]]);

describe('redactRecordedText', () => {
  it('redacts a provider key an escape splits whole when a configured value starts it', () => {
    expect(redactRecordedText(`key ${SPLIT_KEY} end`, overlapping().redact)).toBe('key <secret:OPENAI_API_KEY> end');
  });

  it('redacts the longer of two configured values whole when an escape splits it', () => {
    const ledger = ledgerWith([['SHORT', 'orange-juice'], ['LONG', 'orange-juice-and-more-pulp']]);
    expect(redactRecordedText('a orange-juice-and\u001b[1m-more-pulp b', ledger.redact)).toBe('a <secret:LONG> b');
  });

  it('redacts a value that holds an escape sequence itself, also when a shorter value starts its stripped form', () => {
    const own = ledgerWith([['TOKEN', 'token-value\u001b[32m-colored-tail']]);
    expect(redactRecordedText('x token-value\u001b[32m-colored-tail y', own.redact)).toBe('x <secret:TOKEN> y');
    const overlap = ledgerWith([['SHORT', 'token-value'], ['TOKEN', 'token-value\u001b[32m-colored-tail']]);
    expect(redactRecordedText('x token-value\u001b[32m-colored-tail y', overlap.redact)).toBe('x <secret:TOKEN> y');
  });

  it('redacts a value whose first character an escape swallows', () => {
    const ledger = ledgerWith([['TOKEN', 'Asecret-value-0123456789']]);
    expect(redactRecordedText('x \u001bAsecret-value-0123456789 y', ledger.redact)).not.toContain('secret-value');
  });

  it('keeps nothing when each order leaves a value the other redacts', () => {
    const both = ledgerWith([['PREFIX', 'sk-proj-'], ['TOKEN', 'token-value\u001b[32m-colored-tail']], [['OPENAI_API_KEY', KEY]]);
    const text = `${SPLIT_KEY} and token-value\u001b[32m-colored-tail`;
    const redacted = redactRecordedText(text, both.redact);
    for (const part of ['HIJKLMNOPQRST', 'colored-tail']) expect(redacted).not.toContain(part);
  });

  it('keeps nothing when an unredacted secret happens to be a subsequence of the other pass', () => {
    const ledger = ledgerWith([
      ['PREFIX', 'sk-proj-'],
      ['KEY', 'sk-proj-p1r2i3v4a5t6e7T8o9k0e1n'],
      ['TOKEN', 'private\u001b[34mToken'],
    ]);
    const text = 'sk-proj-p1r2i3v4\u001b[32ma5t6e7T8o9k0e1nprivate\u001b[34mToken';
    const redacted = redactRecordedText(text, ledger.redact);
    expect(redacted).toBe('<redacted>');

    const fable = ledgerWith([['P', 'sk-proj-'], ['K', 'sk-proj-XaYbZc'], ['A', 'X\u001b[31mYZ']]);
    expect(redactRecordedText('X\u001b[31mYZsk-proj-\u001b[31mXaYbZc tail', fable.redact)).toBe('<redacted>');

    const repeated = ledgerWith([
      ['PREFIX', 'sk-proj-'],
      ['KEY', 'sk-proj-1234 AAABBB 5678'],
      ['TOKEN', 'AAA\u001b[34mBBB'],
    ]);
    const textRepeated = 'sk-proj-\u001b[32m1234 AAABBB 5678 AAA\u001b[34mBBB sk-proj-\u001b[32m1234 AAABBB 5678';
    expect(redactRecordedText(textRepeated, repeated.redact)).toBe('<redacted>');
  });

  it('redacts an escape-holding secret wrapped in literal marker-shaped input', () => {
    const token = 'secret-\u001b[32mvalue-0123456789';
    const ledger = ledgerWith([['TOKEN', token], ['OTHER', 'other-secret-value']]);
    expect(redactRecordedText(`key <secret:${token}>`, ledger.redact)).toBe('key <secret:<secret:TOKEN>>');
    expect(redactRecordedText(`other-secret-value key <secret:${token}>`, ledger.redact)).toBe('<secret:OTHER> key <secret:<secret:TOKEN>>');
  });

  it('fails closed when another secret partially overlaps a provider key across an escape in either direction', () => {
    const cleanOverlap = ledgerWith([['OTHER', 'Bearer sk-proj-']], [['OPENAI_API_KEY', KEY]]);
    expect(redactRecordedText(`Bearer \u001b[32m${KEY}`, cleanOverlap.redact)).toBe('<redacted>');

    const rawOverlap = ledgerWith([['OTHER', 'Bearer \u001b[32msk-proj-']], [['OPENAI_API_KEY', KEY]]);
    expect(redactRecordedText(`Bearer \u001b[32m${KEY}`, rawOverlap.redact)).toBe('<redacted>');

    const bothOverlap = ledgerWith(
      [['OTHER', 'Bearer sk-proj-'], ['COLOR', 'Bearer \u001b[32msk-proj-']],
      [['OPENAI_API_KEY', KEY]],
    );
    expect(redactRecordedText(`Bearer \u001b[32m${KEY}`, bothOverlap.redact)).toBe('<redacted>');
  });

  it('strips control sequences carried inside a secret name marker', () => {
    const ledger = ledgerWith([['BAD\u001b[31mNAME', 'top-secret-value']]);
    expect(redactRecordedText('saw top-secret-value', ledger.redact)).toBe('saw <secret:BADNAME>');
  });

  it('only strips text with nothing to redact', () => {
    expect(redactRecordedText('\u001b[1mbold\u001b[0m text\r\n', ledgerWith([['TOKEN', 'token-value-0123']]).redact)).toBe('bold text\r\n');
  });
});

describe('serializeError redacting escapes', () => {
  it('redacts an escape-split provider key whole in the message, the stack, and the details', () => {
    const error = new TestError('ASSERTION_FAILED', `expected ${SPLIT_KEY}`, { details: { observed: SPLIT_KEY } });
    error.stack = `TestError: expected ${SPLIT_KEY}\n    at test (tests/a.e2e.ts:1:1)`;
    const serialized = serializeError(error, { redact: overlapping().redact });
    expect(serialized.message).toBe('expected <secret:OPENAI_API_KEY>');
    expect(serialized.stack).toBe('TestError: expected <secret:OPENAI_API_KEY>\n    at test (tests/a.e2e.ts:1:1)');
    expect(serialized.details).toEqual({ observed: '<secret:OPENAI_API_KEY>' });
  });

  it('redacts an escape-split key with no shorter value starting it', () => {
    const ledger = ledgerWith([], [['OPENAI_API_KEY', KEY]]);
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'key sk-pro\u001b[32mj-ABCDEFGHIJKLMNOPQRST'), { redact: ledger.redact });
    expect(serialized.message).toBe('key <secret:OPENAI_API_KEY>');
  });
});

describe('serializeError default redactor', () => {
  afterEach(() => {
    setErrorRedactor(undefined);
  });

  it('uses the installed process redactor when no per-call redactor is given', () => {
    setErrorRedactor((text) => text.replaceAll('hunter2', '<secret:password>'));
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2'), { phase: 'body' });
    expect(serialized.message).toBe('expected <secret:password>');
  });

  it('lets a per-call redactor win over the installed one', () => {
    setErrorRedactor(() => 'installed');
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2'), {
      redact: (text) => text.replaceAll('hunter2', '<secret:per-call>'),
    });
    expect(serialized.message).toBe('expected <secret:per-call>');
  });

  it('is identity when no redactor is installed', () => {
    expect(serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2')).message).toBe('expected hunter2');
  });
});

describe('redacting an error a program catches itself', () => {
  const redact = (text: string): string => text.replaceAll('hunter2-secret', '<secret:pw>');

  it('rewrites the text fields of its details and keeps the counts', () => {
    const error = new TestError('LOCATOR_NOT_FOUND', 'nothing matched', { details: { locator: 'getByText("hunter2-secret")', name: 'hunter2-secret', matches: 0 } });
    redactErrorDetails(error, redact);
    expect(error.details).toEqual({ locator: 'getByText("<secret:pw>")', name: '<secret:pw>', matches: 0 });
  });

  it('drops details of a shape it cannot read, which it cannot redact either', () => {
    const foreign = Object.assign(new Error('from another copy'), { details: { screenText: 'hunter2-secret' } });
    redactErrorDetails(foreign, redact);
    expect('details' in foreign).toBe(false);
    const plain = new Error('no details');
    redactErrorDetails(plain, redact);
    expect('details' in plain).toBe(false);
  });

  it('rewrites the message, details, and stack of a serialized error taken from another session\'s record', () => {
    const serialized = redactSerializedError(
      { category: 'test', code: 'ASSERTION_FAILED', message: 'saw hunter2-secret', retryable: false, details: { observed: 'hunter2-secret', matches: 1 }, stack: 'Error: saw hunter2-secret\n    at test' },
      redact,
    );
    expect(serialized).toEqual({ category: 'test', code: 'ASSERTION_FAILED', message: 'saw <secret:pw>', retryable: false, details: { observed: '<secret:pw>', matches: 1 }, stack: 'Error: saw <secret:pw>\n    at test' });
  });
});
