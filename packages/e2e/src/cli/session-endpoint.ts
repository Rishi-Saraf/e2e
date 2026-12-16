/** Rendezvous for one project. No project file can redirect a CLI to another socket. */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { envValue } from '@e2e-dev/core/lib/internal/env';
import { discoverConfig, type DiscoveredConfig } from '../config/load.ts';
import { ensurePrivateDir } from '../internal/local-socket.ts';

const Metadata = z.strictObject({
  token: z.string().regex(/^[a-f0-9]{64}$/u),
  nonce: z.string().regex(/^[a-f0-9]{32}$/u),
  version: z.string().min(1),
});

export interface SessionAddress {
  readonly file: string;
  readonly lock: string;
  readonly id: string;
}

export interface Endpoint extends z.infer<typeof Metadata> {
  readonly socket: string;
}

/** Keep control files out of the project, including when a project is shared between users. */
function sessionDirectory(): string {
  if (process.platform === 'win32') {
    const data = envValue(process.env, 'LOCALAPPDATA') ?? path.join(os.homedir(), 'AppData', 'Local');
    if (!path.isAbsolute(data)) throw new ConfigurationError('POLICY_DENIED', 'LOCALAPPDATA must be an absolute path');
    return ensurePrivateDir(path.join(data, 'e2e', 'sessions'));
  }
  const temp = os.tmpdir();
  if (!path.isAbsolute(temp)) throw new ConfigurationError('POLICY_DENIED', 'TMPDIR must be an absolute path');
  return ensurePrivateDir(path.join(temp, `e2e-live-${process.getuid?.()}`));
}

/** The hash distinguishes scopes without writing the project path to the registry. */
function address(dir: string, id: string): SessionAddress {
  return { file: path.join(dir, `${id}.json`), lock: path.join(dir, `${id}.lock`), id };
}

/** Pin the file and the project root separately. Removing a link must not strand a running host. */
export function projectAddress(config?: string): SessionAddress & { project: DiscoveredConfig } {
  const { projectRoot, configPath } = discoverConfig(process.cwd(), config);
  const project = {
    projectRoot: fs.realpathSync(projectRoot),
    configPath: configPath === undefined ? undefined : fs.realpathSync(configPath),
  };
  return { ...hostAddress(project), project };
}

/** Two projects can link to the same config but have different file and artifact roots. */
export function hostAddress({ projectRoot, configPath }: DiscoveredConfig): SessionAddress {
  const scope = createHash('sha256').update(projectRoot);
  if (configPath !== undefined) scope.update('\0').update(configPath);
  return address(sessionDirectory(), scope.digest('hex').slice(0, 24));
}

/** Only enumerate host records in the calling user's private directory. */
export function allAddresses(): SessionAddress[] {
  const dir = sessionDirectory();
  return fs.readdirSync(dir).filter((file) => /^[a-f0-9]{24}\.json$/u.test(file)).map((file) => address(dir, file.slice(0, -5)));
}

/** Derive the address locally. Windows pipes share a namespace, so every launch has an unpredictable name. */
function endpoint(at: SessionAddress, data: z.infer<typeof Metadata>): Endpoint {
  const socket = process.platform === 'win32'
    ? `\\\\.\\pipe\\e2e-live-${data.nonce}`
    : path.join(path.dirname(at.file), `${at.id}.sock`);
  if (process.platform !== 'win32' && Buffer.byteLength(socket) > 103) {
    throw new ConfigurationError('INVALID_ARGUMENT', 'the session socket path is too long; set TMPDIR to a shorter private directory');
  }
  return { ...data, socket };
}

/** Start with fresh credentials even after a crash. */
export function newEndpoint(at: SessionAddress, version: string): Endpoint {
  return endpoint(at, { version, token: randomBytes(32).toString('hex'), nonce: randomBytes(16).toString('hex') });
}

/** Publish only a complete record, under the same lock as the socket claim. */
export function publish(at: SessionAddress, { token, nonce, version }: Endpoint): void {
  const temporary = `${at.file}.${nonce}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ token, nonce, version }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, at.file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Reject a redirected, exposed or damaged record without printing its contents. */
export function lookup(at: SessionAddress, scanning = false): Endpoint | undefined {
  try {
    const stat = fs.lstatSync(at.file);
    const uid = process.getuid?.();
    if (stat.isFile() && stat.size <= 4096 && (uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0))) {
      const parsed = Metadata.safeParse(JSON.parse(fs.readFileSync(at.file, 'utf8')));
      if (parsed.success) return endpoint(at, parsed.data);
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (scanning && (code === 'EACCES' || code === 'EPERM'))) return undefined;
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  // A bad record must not hide other projects or be used to contact a host.
  if (scanning) return undefined;
  throw new ConfigurationError('POLICY_DENIED', `invalid or insecure session record ${at.file}; check its owner and permissions`);
}
