/** Launch the host without keeping a caller's terminal or output pipes alive. */
import { execFile, fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import type { DiscoveredConfig } from '../config/load.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import type { SessionAddress } from './session-endpoint.ts';
import { windowsPowerShell } from './session-windows.ts';
import { SESSION_STARTUP_MS, SessionReply, sessionFailure } from './session-wire.ts';

/** Wait for the exclusive socket claim. No project input or secrets travel in the process arguments. */
async function forkHost(project: DiscoveredConfig, maxSessions: number | undefined, signal: AbortSignal): Promise<SessionReply> {
  signal.throwIfAborted();
  const child = fork(new URL('./session-server.js', import.meta.url), [], {
    cwd: project.projectRoot, detached: true, windowsHide: true, stdio: 'ignore', execArgv: [],
  });
  const startup = AbortSignal.any([signal, AbortSignal.timeout(SESSION_STARTUP_MS)]);
  try {
    const reply = await new Promise<unknown>((resolve, reject) => {
      startup.addEventListener('abort', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host did not start')), { once: true });
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new InfrastructureError('SESSION_CLOSED', 'the session host exited before it could start')));
      child.send({ project, maxSessions });
    });
    return SessionReply.parse(reply);
  } finally {
    child.channel?.unref?.();
    child.unref();
  }
}

// PowerShell can pass duplicate pipe handles in addition to the standard ones.
// Even a detached fork with ignored stdio can inherit them. ShellExecute gives
// this short-lived launcher its own handles. Only it waits for the host's IPC reply.
const ISOLATE = String.raw`
$ErrorActionPreference = 'Stop'
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $env:E2E_SESSION_NODE
$start.Arguments = '"' + $env:E2E_SESSION_LAUNCHER + '"'
$start.WorkingDirectory = [Environment]::CurrentDirectory
$start.UseShellExecute = $true
$start.WindowStyle = 'Hidden'
$launcher = [Diagnostics.Process]::Start($start)
if (!$launcher) { exit 1 }
$launcher.WaitForExit()
exit $launcher.ExitCode
`;

/** Start the same detached host on every platform, keeping the request and reply private. */
export async function launch(
  address: SessionAddress & { project: DiscoveredConfig }, maxSessions: number | undefined, signal: AbortSignal,
): Promise<SessionReply> {
  const { project } = address;
  if (process.platform !== 'win32') return forkHost(project, maxSessions, signal);
  signal.throwIfAborted();
  const dir = mkdtempSync(path.join(path.dirname(address.file), 'start-'));
  const reply = path.join(dir, 'reply');
  try {
    await promisify(execFile)(windowsPowerShell().shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ISOLATE], {
      cwd: project.projectRoot, windowsHide: true, signal, timeout: SESSION_STARTUP_MS,
      env: {
        ...process.env, E2E_SESSION_NODE: process.execPath, E2E_SESSION_LAUNCHER: import.meta.filename,
        E2E_SESSION_START: JSON.stringify({ project, maxSessions, reply }),
      },
    });
    return SessionReply.parse(JSON.parse(readFileSync(reply, 'utf8')));
  } catch (cause) {
    signal.throwIfAborted();
    throw new InfrastructureError('SESSION_CLOSED', 'Windows PowerShell could not start the session host', { cause });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Only the shell-launched helper runs this module as its entry point. The host
// receives neither the launcher's environment keys nor a path to its reply.
if (import.meta.main) {
  const absolute = z.string().refine(path.isAbsolute);
  const { project, maxSessions, reply } = z.strictObject({
    project: z.strictObject({ projectRoot: absolute, configPath: absolute.optional() }),
    maxSessions: z.number().int().min(SESSION_BOUNDS.min).max(SESSION_BOUNDS.max).optional(),
    reply: absolute,
  }).parse(JSON.parse(process.env['E2E_SESSION_START'] ?? ''));
  delete process.env['E2E_SESSION_NODE'];
  delete process.env['E2E_SESSION_LAUNCHER'];
  delete process.env['E2E_SESSION_START'];
  const { projectRoot, configPath } = project;
  const result = await forkHost({ projectRoot, configPath }, maxSessions, new AbortController().signal).catch(sessionFailure);
  writeFileSync(reply, JSON.stringify(result), { flag: 'wx' });
}
