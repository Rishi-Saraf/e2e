/** The one way an error leaves a host's opening: classified, redacted, and stripped of its cause. */

import { classifyError, ConfigurationError, E2EError, serializeError } from '../internal/errors.ts';
import { redactError } from './secrecy.ts';

/** Opening errors go straight to the caller (another test runner, an `@e2e-dev/core` program), never through a report writer. */
export async function redactOpening<T>(open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (cause) {
    throw redactOpeningError(cause);
  }
}

/** Apply the same boundary to synchronous option resolution and asynchronous startup. */
export function redactOpeningError(cause: unknown): E2EError {
  const classified = classifyError(cause);
  // Reads the environment again: a config that loads its own keys and then fails has set them since the opening began.
  const safe = serializeError(classified, { redact: redactError });
  // Arbitrary engine causes can carry non-text secret data; only the sanitized record crosses out.
  const error = safe.category === 'configuration'
    ? new ConfigurationError(safe.code, safe.message, safe.details === undefined ? {} : { details: safe.details })
    : new E2EError(safe.category, safe.code, safe.message, {
      retryable: safe.retryable, ...(safe.details === undefined ? {} : { details: safe.details }),
    });
  error.name = redactError(classified.name);
  if (safe.stack !== undefined) error.stack = safe.stack;
  return error;
}
