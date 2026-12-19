/**
 * Runtime handlers for the `e2e session` CLI subcommands (`open`, `list`,
 * `tools`, `call`, `close`, and hidden `__serve`). Lazy-imported by `cli/session-command.ts`
 * so `e2e run`, `e2e list`, and `--help` never load session or daemon code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { addAbortSignal } from 'node:stream';
import { text as readStreamText } from 'node:stream/consumers';
import { classifyError, codedMessage, ConfigurationError, E2EError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import {
  listAllSessions,
  listDaemonSessions,
  openOnDaemon,
  requireLiveDaemon,
  resolveLiveDaemon,
  sendDaemonRequest,
  type ListedSession,
  type SkippedDaemon,
} from '../session/daemon/client.ts';
import { refuseEngineWithConfig } from '../session/config.ts';
import { ensureSessionDir, resolveSessionScope } from '../session/daemon/socket.ts';
import { OpenSessionSchema, validateOpenSessionOptions, type OpenSessionOptions } from '../session/open-options.ts';
import { sessionHints } from '../session-tools/surface.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
  type SavedImage,
} from './session-args.ts';

const CLOSE_ALL_REPLY_TIMEOUT_MS = 30_000;

export interface SessionOpenFlags {
  readonly config?: string | undefined;
  readonly target?: string | undefined;
  readonly headed?: boolean | undefined;
  readonly path?: string | undefined;
  readonly test?: string | undefined;
  readonly attach?: string | undefined;
  readonly engine?: string | undefined;
  readonly app?: string | undefined;
  readonly url?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionListFlags {
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionToolsFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCallFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly file?: readonly string[] | undefined;
  readonly out?: string | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionCloseFlags {
  readonly session?: string | undefined;
  readonly config?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

export interface SessionServeFlags {
  readonly scope: string;
  readonly log?: string | undefined;
  readonly config?: string | undefined;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function requireNonEmpty(label: string, value: string | undefined): void {
  if (value !== undefined && value.trim() === '') {
    throw new ConfigurationError('INVALID_ARGUMENT', `${label} must not be empty`);
  }
}

async function readAllStdin(signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw cancelledError();
  try {
    return await readStreamText(addAbortSignal(signal, process.stdin));
  } catch (cause) {
    if (signal.aborted) throw cancelledError();
    throw cause;
  }
}

/**
 * Runs one CLI session subcommand with SIGINT/SIGTERM cancellation. Foreground
 * `e2e session` invocations discard `e2e_cli_session` because the background
 * daemon emits `e2e_session` with full session usage and honors `telemetry: false`.
 */
async function runSessionCommand(json: boolean, telemetry: Telemetry, body: (signal: AbortSignal) => Promise<number>): Promise<number> {
  telemetry.discardSession();
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await body(controller.signal);
  } catch (cause) {
    const effective = controller.signal.aborted ? new E2EError('interrupted', 'INTERRUPTED', 'interrupted') : cause;
    const error = classifyError(effective);
    if (json) {
      writeJson({ ok: false, code: error.code, category: error.category, message: redactError(error.message) });
    } else {
      process.stderr.write(`${redactError(codedMessage(effective))}\n`);
    }
    return exitCodeForCategory(error.category);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** `e2e session open`: boots or reuses the scope daemon and opens a live session. */
export function runSessionOpen(version: string, flags: SessionOpenFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    if (flags.url !== undefined && flags.engine === undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', 'e2e session open: --url requires --engine');
    }
    const cwd = process.cwd();
    const engine = flags.engine === undefined ? undefined : parseEngineOption(flags.engine);
    const app = parseAppOptions({ app: flags.app, url: flags.url }, cwd);
    const resolvedConfig = flags.config === undefined ? undefined : path.resolve(cwd, flags.config);
    const openOptions: OpenSessionOptions = {
      ...(flags.attach === undefined ? {} : { attach: flags.attach, cwd }),
      ...(flags.target === undefined ? {} : { target: flags.target }),
      ...(resolvedConfig === undefined ? {} : { config: resolvedConfig }),
      ...(flags.headed === undefined ? {} : { headed: flags.headed }),
      ...(flags.path === undefined ? {} : { path: flags.path }),
      ...(flags.test === undefined ? {} : { test: flags.test }),
      ...(engine === undefined ? {} : { engine }),
      ...(app === undefined ? {} : { app }),
    };
    validateOpenSessionOptions(openOptions, sessionHints('cli'));
    const checked = OpenSessionSchema.safeParse(openOptions);
    if (!checked.success) {
      const issues = checked.error.issues.map((issue) => `${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`);
      throw new ConfigurationError('INVALID_ARGUMENT', `e2e session open: ${issues.join('; ')}`);
    }

    if (engine !== undefined) refuseEngineWithConfig(cwd, undefined, 'cli');
    const scopeInfo = resolveSessionScope(cwd, resolvedConfig);
    const options = scopeInfo.configPath === undefined || resolvedConfig === undefined ? checked.data : { ...checked.data, config: scopeInfo.configPath };
    const reply = await openOnDaemon(
      {
        version,
        cwd,
        scope: scopeInfo.scope,
        configPath: scopeInfo.configPath,
        env: process.env,
        signal,
        onReused: (meta) => {
          if (!json) process.stderr.write(`Using running session daemon (pid ${meta.pid}, started with its initial environment).\n`);
        },
        onNotice: (level, message) => {
          if (!json) process.stderr.write(`[${level}] ${message}\n`);
        },
      },
      options,
    );

    if (json) {
      const { type: _type, ...rest } = reply;
      writeJson({ ok: true, ...rest });
    } else {
      process.stdout.write(`${reply.text}\n`);
    }
    return 0;
  });
}

/** `e2e session list`: lists open sessions for the current scope or across all live daemons (`--all`). */
export function runSessionList(version: string, flags: SessionListFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    let sessions: readonly ListedSession[];
    let skipped: readonly SkippedDaemon[] = [];

    if (flags.all === true) {
      const result = await listAllSessions(version, process.env, signal);
      sessions = result.sessions;
      skipped = result.skipped;
    } else {
      const meta = await resolveLiveDaemon({ cwd: process.cwd(), version, configPath: flags.config, env: process.env, signal });
      sessions = meta === undefined ? [] : await listDaemonSessions(meta, version, signal);
    }

    if (json) {
      writeJson({ ok: true, sessions, ...(skipped.length > 0 ? { skipped } : {}) });
    } else {
      process.stdout.write(`${formatSessionTable(sessions, { color: process.stdout.isTTY === true, scope: flags.all === true })}\n`);
      for (const daemon of skipped) {
        process.stderr.write(`Warning: skipped the session daemon for ${daemon.scope} (e2e ${daemon.version}): ${daemon.reason}\n`);
      }
    }
    return 0;
  });
}

/** `e2e session tools [tool]`: lists tools available in an open session or prints one tool's schema. */
export function runSessionTools(version: string, tool: string | undefined, flags: SessionToolsFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('--session', flags.session);
    requireNonEmpty('tool name', tool);
    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      version,
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });
    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'tools',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        ...(tool === undefined ? {} : { tool }),
      },
      { signal },
    );

    if (json) {
      const { kind: _kind, text: _text, ...structured } = reply.catalog;
      writeJson({ ok: true, ...structured });
    } else {
      process.stdout.write(`${reply.catalog.text}\n`);
    }
    return 0;
  });
}

/** `e2e session call <tool> [args]`: invokes a catalog tool on a live session. */
export function runSessionCall(
  version: string,
  tool: string,
  positionalArgs: string | undefined,
  flags: SessionCallFlags,
  telemetry: Telemetry,
): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('tool name', tool);
    requireNonEmpty('--session', flags.session);
    requireNonEmpty('--out', flags.out);
    const args = await parseCallArgs(positionalArgs, flags.file ?? [], {
      readFile: async (filePath) => {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) {
          throw new ConfigurationError(
            'INVALID_ARGUMENT',
            `--file requires a regular file (${filePath} is not a regular file); use --file <field>=- to read from stdin`,
          );
        }
        return fs.promises.readFile(filePath, { encoding: 'utf8', signal });
      },
      readStdin: () => readAllStdin(signal),
    });

    const meta = await requireLiveDaemon({
      cwd: process.cwd(),
      version,
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });

    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'call',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        tool,
        args,
      },
      { signal },
    );

    let fallbackDir: string | undefined;
    const resolveFallbackDir = (): string => (fallbackDir ??= ensureSessionDir(process.env));
    const imageParts = reply.result.content.filter((part) => part.type === 'image');
    let imageIndex = 0;
    let saveError: ReturnType<typeof classifyError> | undefined;

    const textLines: string[] = [];
    const jsonContent: Record<string, unknown>[] = [];

    for (const part of reply.result.content) {
      if (part.type === 'text') {
        textLines.push(part.text);
        jsonContent.push({ type: 'text', text: part.text });
      } else {
        let saved: SavedImage;
        try {
          const needsFallback = flags.out === undefined && reply.outputDir === undefined;
          saved = saveImagePart(part, {
            out: flags.out,
            index: imageIndex++,
            total: imageParts.length,
            sessionId: reply.sessionId,
            outputDir: reply.outputDir,
            fallbackDir: needsFallback ? resolveFallbackDir() : '',
            cwd: process.cwd(),
          });
        } catch (cause) {
          saveError ??= classifyError(cause);
          textLines.push(redactError(codedMessage(cause)));
          continue;
        }
        const displaySaved: SavedImage = { ...saved, path: redactError(saved.path) };
        textLines.push(formatSavedImageLine(displaySaved));
        jsonContent.push({
          type: 'image',
          mimeType: displaySaved.mimeType,
          path: displaySaved.path,
          bytes: displaySaved.bytes,
        });
      }
    }

    const failure = reply.result.isError === true
      ? { code: reply.errorCode ?? 'ERROR', category: reply.errorCategory ?? 'test' }
      : saveError;
    const shared = { sessionId: reply.sessionId, content: jsonContent };
    if (json && failure !== undefined) {
      writeJson({
        ok: false,
        code: failure.code,
        category: failure.category,
        message: textLines.join('\n') || 'tool call failed',
        ...shared,
      });
    } else if (json) {
      writeJson({ ok: true, ...shared });
    } else if (textLines.length > 0) {
      const stream = failure !== undefined ? process.stderr : process.stdout;
      stream.write(`${textLines.join('\n')}\n`);
    }

    return failure === undefined ? 0 : exitCodeForCategory(failure.category);
  });
}

/** `e2e session close`: closes one session (or all with `--all`, stopping the daemon). */
export function runSessionClose(version: string, flags: SessionCloseFlags, telemetry: Telemetry): Promise<number> {
  const json = flags.json === true;
  return runSessionCommand(json, telemetry, async (signal) => {
    requireNonEmpty('--session', flags.session);
    const meta = await resolveLiveDaemon({
      cwd: process.cwd(),
      version,
      configPath: flags.config,
      session: flags.session,
      env: process.env,
      signal,
    });

    if (meta === undefined) {
      if (flags.session !== undefined) {
        throw new ConfigurationError('NO_SESSION', `session "${flags.session}" is not open; no matching session daemon is running`);
      }
      const text = 'No session is open.';
      if (json) writeJson({ ok: true, closed: false, text });
      else process.stdout.write(`${text}\n`);
      return 0;
    }

    const reply = await sendDaemonRequest(
      meta,
      version,
      {
        type: 'close',
        ...(flags.session === undefined ? {} : { session: flags.session }),
        ...(flags.all === true ? { all: true } : {}),
      },
      {
        signal,
        ...(flags.all === true ? { replyTimeoutMs: CLOSE_ALL_REPLY_TIMEOUT_MS } : {}),
      },
    );

    if (json) writeJson({ ok: true, closed: reply.closed, text: reply.text });
    else process.stdout.write(`${reply.text}\n`);
    return 0;
  });
}

/** Hidden `e2e session __serve` entry point run by the detached background daemon. */
export async function runSessionServe(version: string, flags: SessionServeFlags, telemetry: Telemetry): Promise<number> {
  telemetry.discardSession();
  const { serveSessionDaemon } = await import('../session/daemon/daemon.ts');
  let exitCode: number;
  try {
    exitCode = await serveSessionDaemon({
      cwd: process.cwd(),
      scope: flags.scope,
      configPath: flags.config,
      env: process.env,
      version,
      logPath: flags.log,
      telemetry,
    });
  } catch (cause) {
    const line = `e2e session: ${redactError(errorMessage(cause))}\n`;
    if (flags.log !== undefined) {
      try {
        fs.appendFileSync(flags.log, line, { mode: 0o600 });
      } catch {
        process.stderr.write(line);
      }
    } else {
      process.stderr.write(line);
    }
    exitCode = exitCodeForCategory(classifyError(cause).category);
  }
  await telemetry.flush();
  process.exit(exitCode);
}
