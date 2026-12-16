/**
 * The Chrome DevTools Protocol on the wire: one browser connection over pipe
 * or WebSocket, and flat target sessions (`flatten: true`) routed by sessionId.
 */

import type { Readable, Writable } from 'node:stream';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;

/** A protocol command failure: the method that failed and the CDP error code. */
class ProtocolError extends Error {
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.name = 'ProtocolError';
    this.method = method;
    this.code = code;
  }
}

/** Carries whole JSON-RPC protocol messages in both directions. */
export interface Transport {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message: string };
  readonly sessionId?: string;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly method: string;
  readonly sessionId: string;
}

/** Parses one JSON message off the wire, or undefined if it is not a protocol object. */
function readMessage(raw: string): Message | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { id, method, params, result, error, sessionId } = parsed as Record<string, unknown>;
  const failure = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  return {
    ...(typeof id === 'number' ? { id } : {}),
    ...(typeof method === 'string' ? { method } : {}),
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    params,
    result,
    ...(failure === undefined
      ? {}
      : {
          error: {
            message: String(failure['message']),
            ...(typeof failure['code'] === 'number' ? { code: failure['code'] } : {}),
          },
        }),
  };
}

/**
 * The NUL-delimited pipe transport for Chromium launched with `--remote-debugging-pipe`:
 * commands are written to fd 3 and responses/events are read from fd 4.
 */
export function pipeTransport(write: Writable, read: Readable): Transport {
  const messageHandlers: ((message: string) => void)[] = [];
  const closeHandlers: (() => void)[] = [];
  let buffered: Buffer[] = [];
  let ended = false;
  read.on('data', (chunk: Buffer) => {
    let start = 0;
    let end = chunk.indexOf(0);
    while (end !== -1) {
      buffered.push(chunk.subarray(start, end));
      const message = (buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered)).toString('utf8');
      buffered = [];
      for (const handler of messageHandlers) handler(message);
      start = end + 1;
      end = chunk.indexOf(0, start);
    }
    if (start < chunk.length) buffered.push(chunk.subarray(start));
  });
  const closed = (): void => {
    if (ended) return;
    ended = true;
    for (const handler of closeHandlers) handler();
  };
  read.on('close', closed);
  read.on('error', closed);
  write.on('close', closed);
  write.on('error', closed);
  return {
    send: (message) => {
      if (ended || !write.writable) return;
      write.write(`${message}\0`);
    },
    onMessage: (handler) => void messageHandlers.push(handler),
    onClose: (handler) => void closeHandlers.push(handler),
    close: () => {
      write.end();
      read.destroy();
    },
  };
}

/**
 * One CDP connection. Sessions are flat (`Target.attachToTarget` with
 * `flatten: true`): every target shares the transport and routes by `sessionId`.
 */
export class CdpConnection {
  /** The browser-level root session (empty sessionId). */
  readonly root: CdpSession;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, CdpSession>();
  private closed = false;

  constructor(private readonly transport: Transport) {
    this.root = new CdpSession(this, '');
    transport.onMessage((raw) => {
      let message: Message | undefined;
      try {
        message = readMessage(raw);
      } catch {
        this.close();
        return;
      }
      if (message !== undefined) this.dispatch(message);
    });
    transport.onClose(() => this.handleClose());
  }

  /** Whether the underlying transport is still open. */
  isConnected(): boolean {
    return !this.closed;
  }

  /** Returns the flat session for an attached target id. */
  session(sessionId: string): CdpSession {
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = new CdpSession(this, sessionId);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  /** Sends one raw protocol command and awaits its response. */
  send(method: string, params: unknown, sessionId: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new ProtocolError(method, 'connection closed'));
    const id = this.nextId++;
    this.transport.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId === '' ? {} : { sessionId }) }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, sessionId });
    });
  }

  /** Closes the transport and fails every pending command. */
  close(): void {
    this.transport.close();
    this.handleClose();
  }

  private dispatch(message: Message): void {
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new ProtocolError(pending.method, message.error.message, message.error.code));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (message.method === undefined) return;
    const session = message.sessionId === undefined ? this.root : this.sessions.get(message.sessionId);
    if (message.method === 'Target.detachedFromTarget') {
      const detached = (message.params as { readonly sessionId?: string } | undefined)?.sessionId;
      if (detached !== undefined) this.forget(detached);
    }
    session?.emit(message.method, message.params ?? {});
  }

  /** Drops a detached target session and fails its in-flight commands immediately. */
  private forget(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      this.pending.delete(id);
      pending.reject(new ProtocolError(pending.method, 'session detached'));
    }
    session?.markDetached();
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new ProtocolError(pending.method, 'connection closed'));
    this.pending.clear();
    for (const session of this.sessions.values()) session.markDetached();
    this.sessions.clear();
  }
}

/** One flat protocol session: the browser root or an attached page/frame target. */
export class CdpSession {
  private detached = false;
  private readonly listeners = new Map<string, Set<(params: never) => void>>();

  constructor(
    private readonly connection: CdpConnection,
    readonly id: string,
  ) {}

  /** Whether this session is still attached to an open connection. */
  isAttached(): boolean {
    return !this.detached && this.connection.isConnected();
  }

  /** Sends a typed CDP command on this session. */
  send<M extends keyof Commands>(method: M, ...params: Commands[M]['paramsType']): Promise<Commands[M]['returnType']> {
    if (this.detached) return Promise.reject(new ProtocolError(method, 'session detached'));
    return this.connection.send(method, params[0], this.id) as Promise<Commands[M]['returnType']>;
  }

  /** Subscribes to a typed CDP event on this session; returns the unsubscribe callback. */
  on<E extends keyof Events>(event: E, handler: (params: Events[E][0]) => void): () => void {
    let handlers = this.listeners.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler);
    return () => void handlers.delete(handler);
  }

  /** Emits a protocol event to registered listeners. */
  emit(event: string, params: unknown): void {
    for (const handler of this.listeners.get(event) ?? []) (handler as (params: unknown) => void)(params);
  }

  /** Marks this session detached and drops its listeners. */
  markDetached(): void {
    this.detached = true;
    this.listeners.clear();
  }
}
