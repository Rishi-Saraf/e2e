/** A single authenticated operation per local connection. A disconnect cancels that operation. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import type { Endpoint } from './session-endpoint.ts';
import { SessionReply, SessionRequest } from './session-wire.ts';

const CHALLENGE_BYTES = 32;
const REQUEST_LIMIT = 8 * 1024 * 1024;
const REPLY_LIMIT = 64 * 1024 * 1024;
const HANDSHAKE_MS = 5_000;

/** Reject a truncated frame even when the peer exited normally. */
function interrupted(): InfrastructureError {
  return new InfrastructureError('SESSION_CLOSED', 'lost contact with the session host; check e2e session list before repeating an action');
}

/** Read exactly one frame without consuming bytes from the next. */
function receive(socket: net.Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const clean = (): void => {
      socket.off('readable', read);
      socket.off('close', fail);
      socket.off('end', fail);
    };
    const fail = (): void => {
      clean();
      reject(interrupted());
    };
    const read = (): void => {
      const data = socket.read(size) as Buffer | null;
      if (data === null) return;
      clean();
      if (data.byteLength === size) resolve(data);
      else reject(interrupted());
    };
    if (socket.destroyed || socket.readableEnded) return fail();
    socket.on('readable', read);
    socket.once('end', fail);
    socket.once('close', fail);
    read();
  });
}

/** The peer proves it holds the private record before receiving any project input. */
function proof(key: string, role: 'client' | 'server', challenge: Buffer): Buffer {
  return createHmac('sha256', key).update(role).update(challenge).digest();
}

/** A length prefix bounds an untrusted allocation before JSON decoding. */
function frame(value: unknown, limit: number): Buffer {
  const message = Buffer.from(JSON.stringify(value));
  if (message.length > limit) throw new ConfigurationError('INVALID_ARGUMENT', `session message exceeds ${limit} bytes`);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(message.length);
  return Buffer.concat([size, message]);
}

/** Decode a bounded message before validating its schema. */
async function readMessage(socket: net.Socket, limit: number): Promise<unknown> {
  const size = (await receive(socket, 4)).readUInt32BE();
  if (size === 0 || size > limit) throw interrupted();
  const bytes = await receive(socket, size);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw interrupted();
  }
}

/** Bound authentication and discovery. The host owns the timeout for actual session work. */
function handshake(socket: net.Socket): NodeJS.Timeout {
  socket.on('error', () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
  socket.once('close', () => clearTimeout(timer));
  return timer;
}

/** Verify both challenges and the request before admitting work. */
export async function readRequest(socket: net.Socket, endpoint: Endpoint): Promise<SessionRequest> {
  const timer = handshake(socket);
  const challenge = randomBytes(CHALLENGE_BYTES);
  const client = await receive(socket, CHALLENGE_BYTES);
  socket.write(Buffer.concat([proof(endpoint.token, 'server', client), challenge]));
  const answer = await receive(socket, CHALLENGE_BYTES);
  if (!timingSafeEqual(answer, proof(endpoint.token, 'client', challenge))) throw interrupted();
  const request = SessionRequest.parse(await readMessage(socket, REQUEST_LIMIT));
  clearTimeout(timer);
  return request;
}

/** Flush the response, including errors, before the host exits. */
export function sendReply(socket: net.Socket, reply: SessionReply): void {
  socket.end(frame(reply, REPLY_LIMIT));
}

/** Return undefined only for a definitely absent listener, never after sending a request. */
export async function exchange(endpoint: Endpoint, request: SessionRequest, signal: AbortSignal): Promise<SessionReply | undefined> {
  signal.throwIfAborted();
  const body = frame(request, REQUEST_LIMIT);
  const socket = net.createConnection(endpoint.socket);
  const cancel = (): void => { socket.destroy(); };
  signal.addEventListener('abort', cancel, { once: true });
  const timer = handshake(socket);
  try {
    const connected = await new Promise<boolean>((resolve, reject) => {
      socket.once('connect', () => resolve(true));
      socket.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(false);
        else reject(error);
      });
      socket.once('close', () => reject(interrupted()));
    });
    if (!connected) return undefined;
    const challenge = randomBytes(CHALLENGE_BYTES);
    socket.write(challenge);
    const answer = await receive(socket, CHALLENGE_BYTES);
    if (!timingSafeEqual(answer, proof(endpoint.token, 'server', challenge))) throw interrupted();
    const server = await receive(socket, CHALLENGE_BYTES);
    // A busy host can stall after proving its identity. A list never runs project code.
    if (request.action !== 'list') clearTimeout(timer);
    socket.write(Buffer.concat([proof(endpoint.token, 'client', server), body]));
    const result = SessionReply.safeParse(await readMessage(socket, REPLY_LIMIT));
    if (!result.success) throw interrupted();
    return result.data;
  } catch (cause) {
    signal.throwIfAborted();
    if (request.action === 'list' && cause instanceof InfrastructureError && cause.code === 'SESSION_CLOSED') {
      throw new InfrastructureError('SESSION_CLOSED', 'the session host did not answer the list request', { cause });
    }
    throw cause;
  } finally {
    signal.removeEventListener('abort', cancel);
    socket.destroy();
  }
}
