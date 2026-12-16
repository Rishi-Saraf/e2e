/** Error translation at the CDP chromiumEngine contract boundary. */

import { EngineError, isTimeoutReason } from '@e2e-dev/core/engine';
import { isClassified, message } from '../support.ts';

/** CDP messages indicating a node left the document or its execution context was destroyed. */
export const GONE_PATTERN = /Node is detached|Could not find node with given id|No node with given id found|Cannot find context with specified id|Execution context was destroyed|Inspected target navigated or closed|Target closed|Session closed|session detached/i;

/** CDP messages indicating a navigation race during a read. */
export const NAV_RACE_PATTERN = /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Frame was detached|Node is detached/i;

/** Builds a retryable `NODE_STALE` error. */
export function stale(reason: string, cause?: unknown): EngineError {
  return new EngineError('NODE_STALE', reason, { retryable: true, ...(cause === undefined ? {} : { cause }) });
}

/** Builds a non-retryable `NOT_ACTIONABLE` error. */
export function notActionable(reason: string, cause?: unknown): EngineError {
  return new EngineError('NOT_ACTIONABLE', reason, { retryable: false, ...(cause === undefined ? {} : { cause }) });
}

/** Builds a non-retryable `UNSUPPORTED_CAPABILITY` error. */
export function unsupported(reason: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', reason, { retryable: false });
}

/** Translates a raw CDP or runtime error into the engine error contract. */
export function translateCdpError(cause: unknown, label: string): Error {
  if (isClassified(cause)) return cause;
  if (isTimeoutReason(cause)) return cause as Error;
  if (cause instanceof DOMException && cause.name === 'AbortError') {
    return new EngineError('CANCELLED', `${label} cancelled`, { retryable: false, cause });
  }
  const text = message(cause);
  return new EngineError('ENGINE_FAILURE', `${label} failed: ${text}`, { retryable: false, cause });
}

/** Translates a read error, converting navigation races and detached nodes into retryable `NODE_STALE`. */
export function translateReadError(cause: unknown, label: string): Error {
  if (isClassified(cause)) return cause;
  const text = message(cause);
  if (GONE_PATTERN.test(text) || NAV_RACE_PATTERN.test(text)) {
    return stale(`${label}: ${text}`, cause);
  }
  return translateCdpError(cause, label);
}

/** Translates an input error: timeouts become `ACTION_MAY_HAVE_COMMITTED`. */
export function translateInputError(cause: unknown, label: string): Error {
  if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label} timed out before the page answered; its input may have been dispatched`, {
      retryable: false,
      cause,
    });
  }
  return translateCdpError(cause, label);
}
