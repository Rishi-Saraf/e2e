/** Translate terminal shortcuts into the same tool calls a project exposes over MCP. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { executeSession } from './session-client.ts';
import { sessionFailure, SessionRequest, type SessionReply } from './session-wire.ts';

interface Flags {
  session?: string;
  config?: string;
  json?: boolean;
  all?: boolean;
  target?: string;
  path?: string;
  headed?: boolean;
  test?: string;
  attach?: string;
  engine?: string;
  url?: string;
  bundleId?: string;
  appPath?: string;
  app?: string;
  maxSessions?: number;
  file?: string[];
  out?: string | undefined;
  filename?: string;
  submit?: boolean;
}

type Args = Record<string, unknown>;

/** Avoid printing JSON parse errors, which include unredacted excerpts from the input. */
function invalid(detail: string): never {
  throw new ConfigurationError('INVALID_ARGUMENT', detail);
}

/** Parse object arguments locally before starting any project process. */
function object(text: string, label: string): Args {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid(`${label} must be a JSON object`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be a JSON object`);
  return value as Args;
}

/** An option must never silently overwrite an argument. */
function set(args: Args, field: string, value: unknown): void {
  if (value === undefined) return;
  if (Object.hasOwn(args, field)) invalid(`duplicate argument: ${field}`);
  args[field] = value;
}

/** An explicit engine takes a URL, a configured target takes a path. */
function opening(first: string | undefined, flags: Flags): Args {
  const { engine, target, test, attach, headed, appPath, bundleId } = flags;
  if (first !== undefined && (engine !== undefined ? flags.url : flags.path) !== undefined) invalid('pass the opening path or URL only once');
  if (engine !== undefined && flags.config !== undefined) invalid('--engine cannot be combined with --config');
  if (attach !== undefined && flags.config !== undefined) invalid('--attach cannot be combined with --config');
  const app = flags.app === undefined ? {} : object(flags.app, '--app');
  set(app, 'url', flags.url ?? (engine === undefined ? undefined : first));
  set(app, 'bundleId', bundleId);
  set(app, 'appPath', appPath);
  return {
    target, test, attach, headed,
    path: flags.path ?? (engine === undefined ? first : undefined),
    engine: engine?.trimStart().startsWith('{') ? object(engine, '--engine') : engine,
    app: flags.app === undefined && Object.keys(app).length === 0 ? undefined : app,
  };
}

/** Treat unreadable input like any other invalid command argument. */
function readArgument(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return invalid('cannot read the argument file');
  }
}

/** Read file arguments in the invoking shell's directory, never in the host's working directory. */
function argumentsFor(tool: string, json: string | undefined, flags: Flags): Args {
  const args = json === undefined ? {} : object(json, 'arguments');
  for (const item of flags.file ?? []) {
    const separator = item.indexOf('=');
    const key = item.slice(0, separator);
    if (separator < 1 || separator === item.length - 1 || !/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(key)) invalid('use --file field=path');
    set(args, key, readArgument(item.slice(separator + 1)));
  }
  if (flags.out !== undefined && tool !== 'screenshot') invalid('--out is for the screenshot tool');
  set(args, 'path', flags.out);
  // The terminal has no MCP image part to display. Return a usable file instead.
  if (tool === 'screenshot' && !Object.hasOwn(args, 'path')) args['path'] = `screenshot-${randomUUID()}.png`;
  return args;
}

/** A snapshot prints a hash before a node id. Accept the id with or without it. */
function node(id: string): string {
  return id.replace(/^#/u, '');
}

/** A missing capability still fails at the host, in the same way as a direct tool call. */
function invocation(command: string, args: string[], flags: Flags): { tool: string; args: Args } {
  const [first, second] = args;
  const target = first === undefined ? undefined : node(first);
  switch (command) {
    case 'call': return { tool: first!, args: argumentsFor(first!, second, flags) };
    case 'snapshot': return { tool: 'observe', args: {} };
    case 'click':
      if (second !== undefined && second !== 'left' && second !== 'right') invalid('click button must be left or right');
      return { tool: second === 'right' ? 'right_click' : 'tap', args: { target } };
    case 'dblclick': return { tool: 'double_tap', args: { target } };
    case 'hover': return { tool: 'hover', args: { target } };
    case 'drag': return { tool: 'drag', args: { target, to: node(second!) } };
    case 'fill': return { tool: 'type', args: { target, value: second } };
    case 'type': return { tool: 'type', args: { value: first } };
    case 'press': return { tool: 'press', args: { key: first } };
    case 'select': return { tool: 'select', args: { target, value: second } };
    case 'check':
    case 'uncheck': return { tool: 'check', args: { target, checked: command === 'check' } };
    case 'upload': return { tool: 'upload', args: { target, files: second } };
    case 'goto': return { tool: 'navigate', args: { url: first } };
    case 'go-back': return { tool: 'back', args: {} };
    case 'resize': return { tool: 'resize_viewport', args: { width: Number(first), height: Number(second) } };
    case 'tab-select':
    case 'tab-close': return { tool: command === 'tab-select' ? 'switch_tab' : 'close_tab', args: { tab: Number(first) } };
    case 'screenshot':
      if (first !== undefined && flags.filename !== undefined) invalid('pass the screenshot path only once');
      return { tool: 'screenshot', args: argumentsFor('screenshot', undefined, { out: first ?? flags.filename }) };
    case 'video-start': return { tool: 'start_recording', args: { name: first } };
    case 'video-stop': return { tool: 'stop_recording', args: {} };
    case 'lines': return { tool: 'test_lines', args: {} };
    case 'run-code':
      if ((first === undefined) === (flags.filename === undefined)) invalid('pass code or --filename, exactly once');
      return { tool: 'run_code', args: { code: flags.filename === undefined ? first : readArgument(flags.filename) } };
    default: return invalid('unknown session command');
  }
}

/** Validate the same shape that will cross the socket. */
function requestFor(command: string, args: string[], flags: Flags): SessionRequest {
  const session = flags.session?.replace(/^=/u, '');
  const all = flags.all || command === 'close-all';
  if (session !== undefined && (all || command === 'list')) invalid('--session requires a command that addresses one session');
  if (flags.all && command === 'list' && flags.config !== undefined) invalid('list --all cannot be combined with --config');
  let request: unknown;
  switch (command) {
    case 'open':
      request = {
        action: command, session, options: opening(args[0], flags), maxSessions: flags.maxSessions,
        attachCwd: flags.attach === undefined ? undefined : process.cwd(),
      };
      break;
    case 'list': request = { action: command }; break;
    case 'tools': request = { action: command, session, tool: args[0] }; break;
    case 'close':
    case 'close-all': request = { action: 'close', session, all }; break;
    default: {
      const calls = [invocation(command, args, flags)];
      if (flags.submit) calls.push({ tool: 'press', args: { key: 'Enter', target: calls[0]!.args['target'] } });
      request = { action: 'call', session, calls };
    }
  }
  const parsed = SessionRequest.safeParse(request);
  if (!parsed.success) invalid('invalid session arguments; see e2e session --help');
  return parsed.data;
}

/** Abort just this request on interrupt. The other clients keep their sessions. */
export async function runSession(command: string, args: string[], flags: Flags): Promise<number> {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once('SIGINT', cancel);
  let result: SessionReply;
  try {
    result = await executeSession(requestFor(command, args, flags), flags.config, flags.all === true, controller.signal);
  } catch (cause) {
    result = sessionFailure(cause);
  } finally {
    process.off('SIGINT', cancel);
  }
  if (controller.signal.aborted) return 130;
  const stream = result.ok || flags.json ? process.stdout : process.stderr;
  stream.write(`${flags.json ? JSON.stringify(result) : result.text}\n`);
  return result.ok ? 0 : result.exitCode;
}
