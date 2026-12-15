/**
 * Line-delimited JSON on the step socket from `e2e run --step <action>`.
 * Kept apart from `step-control.ts`, which loads it, and zod with it, only
 * once a socket is in use, since most runs never open one.
 */

import { z } from 'zod';
import { STEP_ACTIONS } from '../run/step-socket.ts';

export { ATTACH_PROTOCOL, AttachHello, AttachRequest, NO_HELD_TEST } from '../run/step-attachment-wire.ts';

/**
 * What a command sends, and what the background run answers: the text the
 * command prints and the exit code it ends with. The starting command names
 * its run's log, so it never drives a run another command started.
 */
export const StepRequest = z.object({ action: z.enum(STEP_ACTIONS), log: z.string().optional() });
export const StepReply = z.object({ text: z.string(), exitCode: z.number() });
