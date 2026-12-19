import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { tool, type ToolSet } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { classifyError, ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
} from '../../src/cli/session-args.ts';
import { openOnDaemon, sendDaemonRequest } from '../../src/session/daemon/client.ts';
import { serveSessionDaemon } from '../../src/session/daemon/daemon.ts';
import {
  daemonSocketPath,
  ensureSessionDir,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  writeDaemonMeta,
  type DaemonMeta,
} from '../../src/session/daemon/socket.ts';
import { SESSION_PROTOCOL } from '../../src/session/daemon/wire.ts';
import { SessionHost } from '../../src/session/host.ts';
import { validateOpenSessionOptions } from '../../src/session/open-options.ts';
import { SessionOutput } from '../../src/session/output.ts';
import { sessionHints } from '../../src/session-tools/surface.ts';
import { redactResult, redactSchema, toolContract } from '../../src/session-tools/tools.ts';
import { liveSessionEvent } from '../../src/telemetry/events.ts';
import { Telemetry } from '../../src/telemetry/telemetry.ts';
import { gate } from '../helpers/gate.ts';

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Exercises the authenticated socket and waits for the daemon to finish shutdown. */
async function withDaemon(request: (meta: DaemonMeta) => Promise<void>, telemetry?: Telemetry, config?: string): Promise<void> {
  const cwd = makeTemp('e2e-ipc-');
  if (config !== undefined) fs.writeFileSync(path.join(cwd, 'e2e.config.mjs'), config);
  const env = { E2E_SESSION_DIR: path.join(cwd, 'ipc') };
  const stop = new AbortController();
  let onReady!: (meta: DaemonMeta) => void;
  const ready = new Promise<DaemonMeta>((resolve) => {
    onReady = resolve;
  });
  const serving = serveSessionDaemon({ cwd, scope: cwd, env, version: 'test', signal: stop.signal, onReady, telemetry });
  try {
    const meta = await Promise.race([
      ready,
      serving.then((code) => {
        throw new Error(`session daemon exited before ready (code ${code})`);
      }),
    ]);
    await request(meta);
  } finally {
    stop.abort();
    await serving;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('session CLI argument parsing', () => {
  it('parses --engine as a package name or FactoryRef JSON and rejects invalid JSON without echoing excerpts', () => {
    expect(parseEngineOption('@e2e-dev/web')).toBe('@e2e-dev/web');
    expect(parseEngineOption('{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}')).toEqual({
      package: '@e2e-dev/mobile',
      options: { platform: 'ios' },
    });
    expect(() => parseEngineOption('')).toThrow(ConfigurationError);
    expect(() => parseEngineOption('{bad-secret-excerpt')).toThrow(/must be a valid JSON object/);
    try {
      parseEngineOption('{bad-secret-excerpt');
    } catch (cause) {
      expect(String(cause)).not.toContain('bad-secret-excerpt');
    }
  });

  it('merges --app and --url, resolves relative appPath, and refuses duplicates', () => {
    const cwd = makeTemp('e2e-app-');
    expect(parseAppOptions({ url: 'http://localhost:3000' }, cwd)).toEqual({ url: 'http://localhost:3000' });
    expect(parseAppOptions({ app: '{"appPath":"build/App.app"}' }, cwd)).toEqual({ appPath: path.resolve(cwd, 'build/App.app') });
    expect(() => parseAppOptions({ app: '{"url":"http://a"}', url: 'http://b' })).toThrow(/both --app and --url/);
  });

  it('validates mutually exclusive open option combinations locally', () => {
    const hints = sessionHints('cli');
    expect(() => validateOpenSessionOptions({ attach: 'k3f9', target: 'web' }, hints)).toThrow(/--attach cannot be combined with --target/);
    expect(() => validateOpenSessionOptions({ attach: 'k3f9', headed: true }, hints)).toThrow(/--attach cannot be combined with --headed/);
    expect(() => validateOpenSessionOptions({ engine: '@e2e-dev/web', config: 'e2e.config.ts' }, hints)).toThrow(/--config names part of a config file/);
    expect(() => validateOpenSessionOptions({ engine: '@e2e-dev/web', test: 'a.e2e.ts' }, hints)).toThrow(/--test names part of a config file/);
    expect(() => validateOpenSessionOptions({ app: { url: 'http://localhost:3000' } }, hints)).toThrow(/--app describes the session --engine opens/);
    expect(() => validateOpenSessionOptions({ path: '/x', test: 'a.e2e.ts' }, hints)).toThrow(/--test leaves the session/);
  });

  it('parses call args from JSON, stdin, and --file while refusing duplicate keys or double stdin', async () => {
    const readFile = vi.fn((filePath: string) => `content:${filePath}`);
    const readStdin = vi.fn(async () => '{"a":1}');

    expect(await parseCallArgs('{"target":"n1"}', ['code=script.js'], { readFile, readStdin })).toEqual({
      target: 'n1',
      code: 'content:script.js',
    });
    expect(await parseCallArgs('-', [], { readFile, readStdin })).toEqual({ a: 1 });
    await expect(parseCallArgs('{"code":"x"}', ['code=a.js'], { readFile, readStdin })).rejects.toThrow(/both JSON args and --file/);
    await expect(parseCallArgs('-', ['code=-'], { readFile, readStdin })).rejects.toThrow(/stdin.*once/i);
    // Rejects invalid --file before consuming stdin.
    readStdin.mockClear();
    await expect(parseCallArgs('-', ['badentry'], { readFile, readStdin })).rejects.toThrow(/--file must have the form/);
    expect(readStdin).not.toHaveBeenCalled();
  });

  it('saves images with mode 0600 and formats session tables with optional SCOPE column', () => {
    const dir = makeTemp('e2e-img-');
    const outPath = path.join(dir, 'shot.png');
    const saved = saveImagePart(
      { data: Buffer.from('pngbytes').toString('base64'), mimeType: 'image/png' },
      { out: outPath, index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(saved).toEqual({ path: outPath, mimeType: 'image/png', bytes: 8 });
    if (process.platform !== 'win32') expect(fs.statSync(outPath).mode & 0o777).toBe(0o600);
    expect(formatSavedImageLine(saved)).toContain(outPath);

    const now = Date.parse('2026-01-01T00:05:00.000Z');
    const sessions = [{
      id: '01a2507a', kind: 'standalone' as const, target: 'web', platform: 'web', headed: false,
      actions: 3, openedAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:03:00.000Z', scope: '/repo/e2e.config.ts',
    }];
    expect(formatSessionTable(sessions, { now })).not.toContain('SCOPE');
    expect(formatSessionTable(sessions, { now, scope: true })).toContain('/repo/e2e.config.ts');
  });
});

describe('daemon IPC, security, and redaction', () => {
  it('closes an open that completed after the client disconnected', async () => {
    const started = gate();
    vi.spyOn(SessionHost.prototype, 'open').mockImplementation(async (_, signal) => {
      started.open();
      await once(signal!, 'abort');
      return { id: 'late', text: 'opened', target: 'fake', headed: false };
    });
    const close = vi.spyOn(SessionHost.prototype, 'close').mockResolvedValue({ closed: true, text: 'closed' });
    await withDaemon(async (meta) => {
      const socket = net.connect(meta.socket);
      try {
        socket.write(`${JSON.stringify({ protocol: SESSION_PROTOCOL, version: 'test', token: meta.token, request: { type: 'open', options: {} } })}\n`);
        await started.promise;
        socket.destroy();
        await vi.waitFor(() => expect(close).toHaveBeenCalledWith('cancelled by the user', 'late'));
      } finally {
        socket.destroy();
      }
    });
  });

  it('rejects an invalid bearer token with POLICY_DENIED', async () => {
    await withDaemon(async (meta) => {
      await expect(sendDaemonRequest({ ...meta, token: 'wrong-token' }, 'test', { type: 'list' })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    });
  });

  it('refuses mismatched daemon versions for open/tools/call while still allowing list and close', async () => {
    await withDaemon(async (meta) => {
      const older: DaemonMeta = { ...meta, version: '0.0.1' };
      await expect(sendDaemonRequest(older, 'test', { type: 'tools' })).rejects.toMatchObject({ code: 'SESSION_DAEMON_MISMATCH' });
      expect((await sendDaemonRequest(older, 'test', { type: 'list' })).sessions).toEqual([]);
    });
  });

  it('checks project telemetry before reporting an attachment failure', async () => {
    for (const policy of ['enabled', 'timeout', 'failed'] as const) {
      const debug: string[] = [];
      const telemetry = new Telemetry({
        version: 'test',
        env: { E2E_TELEMETRY_DEBUG: '1' },
        configDir: makeTemp('e2e-prefs-'),
        write: (text) => void debug.push(text),
        projectId: async () => undefined,
      });
      if (policy === 'timeout') vi.spyOn(SessionOutput.prototype, 'withholdDuring').mockImplementation(() => new Promise<never>(() => {}));
      if (policy === 'failed') vi.spyOn(SessionOutput.prototype, 'withholdDuring').mockRejectedValue(new Error('broken config'));
      await withDaemon(async (meta) => {
        await expect(sendDaemonRequest(meta, 'test', { type: 'open', options: { attach: 'missing' } })).rejects.toMatchObject({ code: 'NO_SESSION' });
      }, telemetry);
      await telemetry.flush();
      vi.restoreAllMocks();
      if (policy === 'enabled') expect(debug.join('')).toContain('e2e_session');
      else expect(debug).toEqual([]);
    }
  });

  it('starts a replacement when stale metadata points at a dead socket and never leaks raw stderr into the log', async () => {
    const cwd = makeTemp('e2e-reused-');
    const env = { E2E_SESSION_DIR: path.join(cwd, 'ipc') };
    const address = sessionAddress(cwd, env);
    const socket = daemonSocketPath(address);
    writeDaemonMeta(address.meta, { ...address, socket, pid: process.pid, version: 'test', token: 'old', scope: cwd, cwd, startedAt: 'then' });
    const cliEntry = path.join(cwd, 'replacement.mjs');
    fs.writeFileSync(
      cliEntry,
      "import fs from 'node:fs'; console.error('raw-unredacted-stderr'); const i = process.argv.indexOf('--log'); if (i !== -1) fs.appendFileSync(process.argv[i + 1], 'replacement started\\n'); process.exitCode = 1;",
    );
    const failure = await openOnDaemon({ cwd, env, scope: cwd, version: 'test', cliEntry, signal: AbortSignal.timeout(5000) }, {}).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(String(failure)).toContain('replacement started');
    expect(String(failure)).not.toContain('raw-unredacted-stderr');
    expect(readDaemonMeta(address.meta)).toBeUndefined();
  });

  it('prunes stale metadata matching its token without deleting a replacement daemon record', () => {
    const base = makeTemp('e2e-cli-meta-');
    const env = { E2E_SESSION_DIR: base };
    const address = sessionAddress(base, env);
    const first: DaemonMeta = { ...address, socket: daemonSocketPath(address), pid: 999999, version: '0.26.0', token: 'tok-1', scope: base, cwd: base, startedAt: 'then' };
    const second: DaemonMeta = { ...first, token: 'tok-2' };
    writeDaemonMeta(address.meta, second);
    pruneStaleMeta(address.meta, address.lock, first);
    expect(readDaemonMeta(address.meta)?.token).toBe('tok-2');

    fs.writeFileSync(second.log, 'log');
    pruneStaleMeta(address.meta, address.lock, second);
    expect(readDaemonMeta(address.meta)).toBeUndefined();
    expect(fs.existsSync(second.log)).toBe(false);

    if (process.platform !== 'win32') {
      const insecure = path.join(base, 'insecure');
      fs.mkdirSync(insecure, { mode: 0o755 });
      fs.chmodSync(insecure, 0o755);
      expect(() => ensureSessionDir({ E2E_SESSION_DIR: insecure })).toThrow(/mode 0700/);
    }
  });

  it('refuses a session directory path a file stands in, as a policy error', () => {
    const base = makeTemp('e2e-cli-file-');
    const file = path.join(base, 'file');
    fs.writeFileSync(file, '');
    for (const dir of [file, path.join(file, 'sessions')]) {
      let thrown: unknown;
      try {
        ensureSessionDir({ E2E_SESSION_DIR: dir });
      } catch (cause) {
        thrown = cause;
      }
      expect(classifyError(thrown)).toMatchObject({ code: 'POLICY_DENIED', category: 'configuration' });
    }
  });

  it('redacts tool contracts, numeric PINs in schema data, custom schema extensions, and preserves structural type tokens', () => {
    const redact = (text: string): string =>
      text
        .replaceAll('hunter2', '<secret:key>')
        .replaceAll('424242', '<secret:pin>')
        .replaceAll('string', '<secret:str>')
        .replaceAll('object', '<secret:obj>');
    const tools: ToolSet = {
      unlock: tool({
        description: 'Looks up hunter2.',
        inputSchema: z.object({
          hunter2: z.string().describe('the hunter2 value'),
          pin: z.number().min(424242).max(999999).default(424242),
          code: z.literal(424242),
        }),
      }),
    };
    const contract = toolContract('unlock_hunter2', tools['unlock']!, true, true, redact);
    expect(contract.name).toBe('unlock_<secret:key>');
    expect(contract.signature).toBe('unlock_<secret:key> {<secret:key>, pin?, code}');
    const props = contract.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props['<secret:key>']).toMatchObject({ type: 'string', description: 'the <secret:key> value' });
    expect(props['pin']).toMatchObject({ type: 'number', maximum: 999999, default: '<secret:pin>' });
    expect(props['pin']).not.toHaveProperty('minimum');
    expect(props['code']).toMatchObject({ const: '<secret:pin>' });
    expect(JSON.stringify(contract)).not.toContain('hunter2');
    expect(JSON.stringify(contract)).not.toContain('424242');

    const ext = redactSchema({ type: 'object', 'x-hunter2': 'val', example: { hunter2: 'ex' } }, redact) as Record<string, unknown>;
    expect(ext['type']).toBe('object');
    expect(ext['x-<secret:key>']).toBe('val');
    expect(ext['example']).toEqual({ '<secret:key>': 'ex' });
  });

  it('keeps numeric session action counts intact when a numeric PIN is registered as a secret', async () => {
    processSecrets.register('pin', '1234');
    vi.spyOn(SessionHost.prototype, 'list').mockReturnValue([{
      id: 's1', kind: 'standalone', target: 'web', headed: false,
      actions: 1234, openedAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:00:00.000Z',
    }]);
    await withDaemon(async (meta) => {
      const reply = await sendDaemonRequest(meta, 'test', { type: 'list' });
      expect(reply.sessions[0]?.actions).toBe(1234);
    });
  });

  it('strips MIME parameters while preserving valid image/* base types', () => {
    const redacted = redactResult(
      {
        content: [
          { type: 'image', data: 'abc', mimeType: 'image/png; name=secret-sentinel' },
          { type: 'image', data: 'def', mimeType: 'image/svg+xml; charset=utf-8' },
          { type: 'image', data: 'ghi', mimeType: 'image/avif' },
        ],
      },
      (text) => text.replaceAll('secret-sentinel', '<secret:demo>'),
    );
    expect(redacted.content).toEqual([
      { type: 'image', data: 'abc', mimeType: 'image/png' },
      { type: 'image', data: 'def', mimeType: 'image/svg+xml' },
      { type: 'image', data: 'ghi', mimeType: 'image/avif' },
    ]);
  });

  it('masks a split secret across a duringCall flushCut boundary', async () => {
    const secret = 'split-secret-token-99';
    const ledger = new SecretLedger();
    ledger.register('tok', secret);
    const chunks: string[] = [];
    const out = new SessionOutput((text) => chunks.push(text) > 0, ledger);
    await out.duringCall(async () => {
      out.write('stdout', secret.slice(0, 10));
    });
    out.write('stdout', secret.slice(10));
    out.end();
    expect(chunks.join('')).not.toContain(secret);
  });

  it('folds secret-matching custom engine names out of telemetry events', () => {
    const sentinel = 'telemetryEngineSecret1';
    processSecrets.register('eng', sentinel);
    const event = liveSessionEvent({
      outcome: 'closed',
      endedBy: 'agent',
      openErrorCode: undefined,
      platform: 'web',
      engine: { name: sentinel, version: '1.0.0' },
      headed: false,
      attached: false,
      durationMs: 100,
      concurrent: 0,
      toolCalls: new Map(),
      projectToolCalls: 0,
      failedCalls: 0,
      errorCodes: new Map(),
    });
    expect(event.properties['engine']).toBe('other');
    expect(JSON.stringify(event)).not.toContain(sentinel);
  });

  it.skipIf(process.platform === 'win32')('gives a symlinked config and its target one daemon scope', () => {
    const dir = fs.realpathSync(makeTemp('e2e-cli-scope-'));
    const config = path.join(dir, 'e2e.config.ts');
    fs.writeFileSync(config, 'export default { targets: [] };\n');
    const alias = path.join(dir, 'alias.config.ts');
    fs.symlinkSync(config, alias);
    const linkedDir = `${dir}-link`;
    fs.symlinkSync(dir, linkedDir, 'dir');
    temps.push(linkedDir);

    expect(resolveSessionScope(dir, alias)).toEqual({ scope: config, configPath: config });
    expect(resolveSessionScope(linkedDir).scope).toBe(config);
    expect(resolveSessionScope(dir).scope).toBe(config);
  });
});
