/**
 * Worker process bootstrapper. Enables Node's V8 compile cache before loading
 * the worker module graph so `session.ts`, `core`, the project config, test
 * files, and engines (`playwright-core`) reuse compiled bytecode across runs.
 */

import nodeModule from 'node:module';
import { onBun } from '../../internal/runtime.ts';
import type { ChildProcessInbound } from './protocol.ts';

if (!onBun) nodeModule.enableCompileCache?.();

if (process.send === undefined) {
  process.stderr.write('e2e worker requires an IPC channel\n');
  process.exit(1);
}

// Interrupts arrive over IPC; terminal signals target the runner process.
process.on('SIGINT', () => undefined);
process.on('SIGTERM', () => undefined);

// A cold worker may receive bootstrap while Node is still loading the runtime.
const buffered: ChildProcessInbound[] = [];
const bufferMessage = (message: ChildProcessInbound): void => {
  buffered.push(message);
};
process.on('message', bufferMessage);
const { startWorkerProcess } = await import('./main.ts');
process.off('message', bufferMessage);
if (!process.connected) process.exit(1);
startWorkerProcess(buffered);
