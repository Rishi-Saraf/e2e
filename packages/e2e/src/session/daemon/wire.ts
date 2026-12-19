/**
 * Line-delimited JSON protocol between the `e2e session` CLI client and its
 * detached background daemon. One command per authenticated connection: the
 * client sends one `ClientEnvelope`, the daemon replies `accepted`, streams
 * optional `notice` frames, and sends one terminal reply. Closing the socket
 * cancels an in-flight request.
 */

import { z } from 'zod';
import { ToolContractSchema } from '../../session-tools/tool-contract.ts';
import { OpenSessionSchema } from '../open-options.ts';

/** Bump only on incompatible changes to the wire frames below. */
export const SESSION_PROTOCOL = 1;

const ErrorCategorySchema = z.enum(['test', 'configuration', 'infrastructure', 'interrupted', 'internal']);
const NoticeLevelSchema = z.enum(['info', 'warning', 'error']);

const SessionContentPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
]);

const SessionInfoSchema = z.object({
  id: z.string(),
  kind: z.enum(['standalone', 'attached']),
  target: z.string(),
  platform: z.string().optional(),
  engine: z.object({ name: z.string(), version: z.string() }).optional(),
  headed: z.boolean(),
  actions: z.number().int().nonnegative(),
  openedAt: z.string(),
  lastActivityAt: z.string(),
  outputDir: z.string().optional(),
});

const DaemonRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('open'), options: OpenSessionSchema }),
  z.object({ type: z.literal('list') }),
  z.object({ type: z.literal('tools'), session: z.string().min(1).optional(), tool: z.string().min(1).optional() }),
  z.object({
    type: z.literal('call'),
    session: z.string().min(1).optional(),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal('close'), session: z.string().min(1).optional(), all: z.boolean().optional() }),
]);
export type DaemonRequest = z.infer<typeof DaemonRequestSchema>;

export const ClientEnvelope = z.object({
  protocol: z.number().int().positive(),
  version: z.string().min(1),
  token: z.string().min(1),
  request: DaemonRequestSchema,
});
export type ClientEnvelope = z.infer<typeof ClientEnvelope>;

const CatalogReplySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('list'),
    sessionId: z.string(),
    target: z.string(),
    text: z.string(),
    tools: z.array(ToolContractSchema).readonly(),
  }),
  z.object({
    kind: z.literal('detail'),
    sessionId: z.string(),
    target: z.string(),
    text: z.string(),
    tool: ToolContractSchema,
  }),
]);

const OpenedReply = z.object({
  type: z.literal('opened'),
  sessionId: z.string(),
  target: z.string(),
  platform: z.string().optional(),
  engine: z.object({ name: z.string(), version: z.string() }).optional(),
  headed: z.boolean(),
  outputDir: z.string().optional(),
  text: z.string(),
});

const SessionsReply = z.object({
  type: z.literal('sessions'),
  scope: z.string(),
  sessions: z.array(SessionInfoSchema),
});

const CatalogReply = z.object({
  type: z.literal('catalog'),
  catalog: CatalogReplySchema,
});

const CalledReply = z.object({
  type: z.literal('called'),
  sessionId: z.string(),
  outputDir: z.string().optional(),
  errorCode: z.string().optional(),
  errorCategory: ErrorCategorySchema.optional(),
  result: z.object({
    content: z.array(SessionContentPartSchema),
    isError: z.boolean().optional(),
  }),
});

const ClosedReply = z.object({
  type: z.literal('closed'),
  closed: z.boolean(),
  text: z.string(),
});

export const DaemonReply = z.discriminatedUnion('type', [
  z.object({ type: z.literal('accepted') }),
  z.object({ type: z.literal('notice'), level: NoticeLevelSchema, message: z.string() }),
  OpenedReply,
  SessionsReply,
  CatalogReply,
  CalledReply,
  ClosedReply,
  z.object({
    type: z.literal('error'),
    category: ErrorCategorySchema,
    code: z.string(),
    message: z.string(),
    stopping: z.boolean().optional(),
  }),
]);
export type DaemonReply = z.infer<typeof DaemonReply>;

export type RequestKind = DaemonRequest['type'];

export type DaemonReplyMap = {
  readonly open: z.infer<typeof OpenedReply>;
  readonly list: z.infer<typeof SessionsReply>;
  readonly tools: z.infer<typeof CatalogReply>;
  readonly call: z.infer<typeof CalledReply>;
  readonly close: z.infer<typeof ClosedReply>;
};

export const REPLY_SCHEMAS: { readonly [K in RequestKind]: z.ZodType<DaemonReplyMap[K]> } = {
  open: OpenedReply,
  list: SessionsReply,
  tools: CatalogReply,
  call: CalledReply,
  close: ClosedReply,
};
