/** Adapt terminal requests to the same session host as the MCP server. */
import { ConfigurationError, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { OperationQueue } from '@e2e-dev/core/lib/internal/operation-queue';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import { onBun } from '../internal/runtime.ts';
import { rerunCommand } from './shell-argument.ts';
import type { SessionHost } from '../mcp/session.ts';
import type { SessionInfo, SessionReply, SessionRequest } from './session-wire.ts';

type TerminalHost = Pick<SessionHost, 'openWithInfo' | 'list' | 'sessionState' | 'pressSupport' | 'call' | 'catalog' | 'close' | 'closeAll'>;

/** One project host owns the names. A name never replaces a session's identity. */
export class SessionCommands {
  private readonly queues = new Map<string, OperationQueue>();
  private readonly names = new Map<string, string>();
  private readonly opening = new Set<string>();
  private drain?: Promise<string | undefined>;

  constructor(private readonly host: TerminalHost, private readonly limit: number) {}

  /** Drop queues and aliases for sessions that expired between requests. */
  private list(): SessionInfo[] {
    const live = this.host.list();
    for (const id of this.queues.keys()) {
      if (!live.some((session) => session.sessionId === id)) this.queues.delete(id);
    }
    for (const [name, id] of this.names) {
      // Keep aliases for as long as the registry remembers why their sessions ended.
      if (this.host.sessionState(id) === undefined) this.names.delete(name);
    }
    return live.map((session) => {
      if (!this.queues.has(session.sessionId)) this.queues.set(session.sessionId, new OperationQueue());
      const entry = [...this.names].find(([, id]) => id === session.sessionId);
      return entry === undefined ? session : { ...session, name: redactError(entry[0]) };
    });
  }

  /** Reserve an alias before any asynchronous setup, and release it on failure too. */
  private async open(request: Extract<SessionRequest, { action: 'open' }>, signal: AbortSignal): Promise<SessionReply> {
    const { options, maxSessions, session: name } = request;
    if (maxSessions !== undefined && maxSessions !== this.limit) {
      if (onBun) throw new ConfigurationError('INVALID_ARGUMENT', 'Bun supports one session per project. Omit --max-sessions or set it to 1.');
      throw new ConfigurationError('INVALID_ARGUMENT', `this host uses --max-sessions ${this.limit}; close all sessions before changing it`);
    }
    if (name !== undefined) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/u.test(name)) {
        throw new ConfigurationError('INVALID_ARGUMENT', 'a session name must contain 1 to 32 letters, digits, underscores or hyphens');
      }
      const previous = this.names.get(name);
      if (this.opening.has(name) || (previous !== undefined && this.host.sessionState(previous) !== 'ended')) {
        throw new ConfigurationError('SESSION_OPEN', `session "${name}" already exists; choose another name or close it first`);
      }
      this.opening.add(name);
    }
    try {
      // Keep a caller's config spelling for the hint only. The host reloads its pinned path.
      const opened = await this.host.openWithInfo(options, signal, {
        attachCwd: request.attachCwd,
        rerun: (test, target) => rerunCommand([
          'e2e', 'session', 'open',
          ...(name === undefined ? [] : [`--session=${name}`]),
          ...(options.headed ? ['--headed'] : []),
          ...(request.rerunConfig === undefined ? [] : ['--config', request.rerunConfig]),
          '--target', target, '--test', test,
        ]),
      });
      if (name !== undefined) this.names.set(name, opened.sessionId);
      return { ...opened, ok: true, text: redactError(opened.text), ...(name === undefined ? {} : { name: redactError(name) }) };
    } finally {
      if (name !== undefined) this.opening.delete(name);
    }
  }

  /** Keep classified failures separate from text. The text can contain a re-observation after a failed action. */
  private async call(session: string | undefined, request: Extract<SessionRequest, { action: 'call' }>, signal: AbortSignal): Promise<SessionReply> {
    const calls = [request.call];
    if (request.submit) {
      const support = this.host.pressSupport(session);
      const target = request.call.args['target'];
      // A node fill need not move focus. A keyboard fallback could submit a different field.
      if (target === undefined ? !support?.keyboard : !support?.node) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'this engine cannot send Enter to that input. Omit --submit to type without pressing Enter.');
      }
      calls.push({ tool: 'press', args: target === undefined ? { key: 'Enter' } : { key: 'Enter', target } });
    }
    const output: string[] = [];
    for (const { tool, args } of calls) {
      let failure: { code: string; exitCode: number } | undefined;
      const result = await this.host.call(session, tool, args, { signal }, (code, category) => {
        failure = { code: redactError(code), exitCode: exitCodeForCategory(category) };
      });
      const text: string[] = [];
      let hasImage = false;
      for (const part of result.content) {
        if (part.type === 'text') text.push(redactError(part.text));
        else hasImage = true;
      }
      if (hasImage) {
        if (!text.some((part) => part.trim()) && failure === undefined && !result.isError) {
          throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'the tool ran and returned only images. Use e2e mcp to receive images.');
        }
        text.push('The terminal omitted image content.');
      }
      output.push(...text);
      if (failure !== undefined || result.isError) {
        return { ok: false, text: output.join('\n'), ...(failure ?? { code: 'ERROR', exitCode: 1 }) };
      }
    }
    return { ok: true, text: output.join('\n') };
  }

  /** Join a user's close-all on exit. Its callers already receive any cleanup failure. */
  async shutdown(): Promise<void> {
    if (this.drain === undefined) await this.host.closeAll('the session host is shutting down');
    else await this.drain.catch(() => undefined);
  }

  /** A project-wide close drains this host, including any opens still provisioning an app. */
  async dispatch(request: SessionRequest, signal: AbortSignal): Promise<SessionReply> {
    if (request.action === 'list' && request.lookup !== undefined) {
      return this.host.sessionState(request.lookup) === undefined
        ? { ok: true, text: '' }
        : { ok: true, text: '', sessionId: request.lookup };
    }
    const sessions = this.list();
    if (request.action === 'list') return { ok: true, sessions, text: '' };
    if (request.action === 'open') return this.open(request, signal);
    // A second call for --submit must never switch to a different session.
    const session = request.session === undefined
      ? (sessions.length === 1 ? sessions[0]!.sessionId : undefined)
      : this.names.get(request.session) ?? request.session;
    switch (request.action) {
      case 'tools':
        return { ok: true, text: redactError(await this.host.catalog(session, request.tool)) };
      case 'call': {
        // The host queues individual tools. Keep typing and Enter together across clients.
        const queue = session === undefined ? undefined : this.queues.get(session);
        const invoke = () => this.call(session, request, signal);
        return queue === undefined ? invoke() : queue.run(invoke, signal);
      }
      case 'close': {
        const message = request.all
          ? await (this.drain ??= this.host.closeAll('closed by the user'))
          : await this.host.close('closed by the user', session);
        return { ok: true, text: redactError(message ?? 'No sessions open.') };
      }
    }
  }
}
