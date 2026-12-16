/** A request per connection. Only the local server evaluates a project's code. */
import { z } from 'zod';
import { classifyError, codedMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import { OpenSessionSchema } from '../mcp/open-options.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';

/** How long the client waits for a host and an unused host waits for its first open. */
export const SESSION_STARTUP_MS = 30_000;

const name = z.string().min(1);
const selector = { session: name.optional() };
const invocation = z.strictObject({ tool: name, args: z.record(z.string(), z.unknown()) });

export const SessionRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('open'), ...selector, options: OpenSessionSchema.omit({ config: true }),
    attachCwd: name.optional(),
    rerunConfig: name.optional(),
    maxSessions: z.number().int().min(SESSION_BOUNDS.min).max(SESSION_BOUNDS.max).optional(),
  }),
  z.strictObject({ action: z.literal('list'), lookup: z.uuidv7().optional() }),
  z.strictObject({ action: z.literal('tools'), ...selector, tool: name.optional() }),
  z.strictObject({ action: z.literal('call'), ...selector, call: invocation, submit: z.boolean().optional() }),
  z.strictObject({ action: z.literal('close'), ...selector, all: z.boolean().optional() }),
]);
export type SessionRequest = z.infer<typeof SessionRequest>;

const info = z.object({
  sessionId: z.uuidv7(), name: z.string().optional(), target: z.string(), platform: z.string(),
  kind: z.enum(['attached', 'standalone']), headed: z.boolean(),
});
export type SessionInfo = z.infer<typeof info>;

export const SessionReply = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true), text: z.string(), ...info.partial().shape, sessions: z.array(info).optional(),
    testStatus: z.enum(['passed', 'failed', 'timed-out', 'skipped', 'interrupted']).optional(),
  }),
  z.object({ ok: z.literal(false), text: z.string(), code: z.string(), exitCode: z.number().int() }),
]);
export type SessionReply = z.infer<typeof SessionReply>;

/** Both parser and host errors use the published CLI envelope. Local IPC stays private. */
export function sessionJson(reply: SessionReply): string {
  return JSON.stringify({ schemaVersion: 'terminal-session-1', ...reply });
}

/** Keep the runner's error categories and redact before crossing the process boundary. */
export function sessionFailure(cause: unknown): SessionReply {
  const error = classifyError(cause);
  return { ok: false, text: redactError(codedMessage(error)), code: redactError(error.code), exitCode: exitCodeForCategory(error.category) };
}
