/** A split handshake lets tests control when a client proves its identity and sends its request. */
import { createHmac, randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import type { Endpoint } from '../../src/cli/session-endpoint.ts';

/** Stop after the host's challenge, before the host admits this connection. */
export async function beginList(at: Endpoint, fault?: 'wrong token' | 'truncated'): Promise<{ socket: Socket; frame: Buffer }> {
  const socket = createConnection(at.socket);
  try {
    socket.write(randomBytes(32));
    let received = Buffer.alloc(0);
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      received = Buffer.concat([received, chunk]);
      if (received.length >= 64) break;
    }
    if (received.length !== 64) throw new Error('incomplete server handshake');
    const token = fault === 'wrong token' ? 'wrong' : at.token;
    const proof = createHmac('sha256', token).update('client').update(received.subarray(32)).digest();
    const message = Buffer.from(JSON.stringify({ action: 'list' }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(message.length + (fault === 'truncated' ? 1 : 0));
    return { socket, frame: Buffer.concat([proof, size, message]) };
  } catch (cause) {
    socket.destroy();
    throw cause;
  }
}
