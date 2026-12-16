/** Reads the device's lock state through agent-device's `lock-screen status`. */

import { isAgentDeviceError, normalizeAgentDeviceError } from 'agent-device';
import { EngineError } from '@e2e-dev/core/engine';
import type { DeviceSelection } from './bindings.ts';
import { message } from './errors.ts';
import type { AgentDeviceClient } from './options.ts';

/**
 * The refusal a daemon older than agent-device 0.21.47 sends for
 * `action: 'status'`, word for word. Daemons raise `INVALID_ARGS` for other
 * faults too (a session selector conflict, a remote connection or plugin
 * mismatch), so only this message means the status read is missing.
 */
const PRE_STATUS_REFUSAL = 'lock-screen requires exactly one action: lock, unlock.';

/**
 * Reads whether the device's screen is locked without changing anything on it.
 *
 * A daemon older than agent-device 0.21.47 refuses `action: 'status'` with
 * {@link PRE_STATUS_REFUSAL}, which becomes `UNSUPPORTED_CAPABILITY`. Every
 * other failure reaches the caller's error translation untouched, so a
 * missing session stays `INVALID_STATE` and any other `INVALID_ARGS` stays
 * `ENGINE_FAILURE` with its hint. A missing or unrecognized `state` is
 * `ENGINE_FAILURE`.
 */
export async function readLocked(client: AgentDeviceClient, selection: DeviceSelection): Promise<boolean> {
  let result: Awaited<ReturnType<AgentDeviceClient['command']['lockScreen']>>;
  try {
    result = await client.command.lockScreen({ ...selection, action: 'status' });
  } catch (cause) {
    if (isPreStatusRefusal(cause)) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `context.isLocked failed: ${message(cause)}`, {
        retryable: false,
        cause,
      });
    }
    throw cause;
  }
  const state = typeof result === 'object' && result !== null ? (result as { readonly state?: unknown }).state : undefined;
  if (state === 'locked') return true;
  if (state === 'unlocked') return false;
  throw new EngineError(
    'ENGINE_FAILURE',
    state === undefined
      ? 'context.isLocked failed: agent-device reported no lock state'
      : `context.isLocked failed: agent-device reported unexpected lock state ${JSON.stringify(state)}`,
    { retryable: false },
  );
}

/** True for the refusal of a daemon that has no `lock-screen status`. */
function isPreStatusRefusal(cause: unknown): boolean {
  if (!isAgentDeviceError(cause)) return false;
  const normalized = normalizeAgentDeviceError(cause);
  return normalized.code === 'INVALID_ARGS' && normalized.message.trim() === PRE_STATUS_REFUSAL;
}
