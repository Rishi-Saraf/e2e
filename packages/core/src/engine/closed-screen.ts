/**
 * Structured pre-dispatch refusal thrown by engines when a named screen has
 * closed while another screen remains open. Marking `FIRST_SCREEN` refusals
 * with a non-enumerable symbol brand lets interactive `run_code` fall back to
 * the active open screen without matching untrusted error message text.
 */

import { isE2EError, TestError } from '../internal/errors.ts';
import { FIRST_SCREEN } from './contract.ts';

/** Non-spoofable cross-realm symbol attached to `closedScreenError(FIRST_SCREEN)`. */
const CLOSED_FIRST_SCREEN_BRAND = Symbol.for('e2e.closedFirstScreen.v1');

/**
 * Creates the `ACTION_FAILED` error an engine throws before dispatch when
 * `screen` has closed while another screen remains open. When `screen` is
 * `FIRST_SCREEN`, marks the error so interactive `run_code` can safely fall
 * back to the active open screen.
 */
export function closedScreenError(screen: string): TestError {
  const error = new TestError(
    'ACTION_FAILED',
    `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`,
  );
  if (screen === FIRST_SCREEN) {
    Object.defineProperty(error, CLOSED_FIRST_SCREEN_BRAND, { value: true });
  }
  return error;
}

/** True only when `cause` was created by `closedScreenError(FIRST_SCREEN)`. */
export function isClosedFirstScreenError(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    Reflect.get(cause, CLOSED_FIRST_SCREEN_BRAND) === true &&
    isE2EError(cause) &&
    cause.code === 'ACTION_FAILED'
  );
}
