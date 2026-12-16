/** Rendezvous for one project. No project file can redirect a CLI to another socket. */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ConfigurationError, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { envValue } from '@e2e-dev/core/lib/internal/env';
import { discoverConfig, type DiscoveredConfig } from '../config/load.ts';
import { ensurePrivateDir } from '../internal/local-socket.ts';
import { privateWindowsPath } from './session-windows.ts';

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
    const dir = path.join(data, 'e2e', 'sessions');
    if (!privateWindowsPath(dir, 'directory')) {
      throw new ConfigurationError('POLICY_DENIED', `Windows PowerShell could not verify ${dir}. Check that only your account owns and can access this session directory.`);
    }
    return dir;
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
export function publish(at: SessionAddress, { token, nonce, version }: Endpoint, startupDir?: string): void {
  const temporary = `${at.file}.${nonce}`;
  const windows = process.platform === 'win32';
  if (windows && !privateWindowsPath(temporary, 'create-file')) {
    throw new ConfigurationError('POLICY_DENIED', `Cannot create a private session record in ${path.dirname(at.file)}. Check that only your account can access this directory.`);
  }
  // On Windows only open the empty record that PowerShell exclusively created and checked.
  const fd = fs.openSync(temporary, windows ? 'r+' : 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({ token, nonce, version }));
    } finally {
      fs.closeSync(fd);
    }
    // The caller can cancel while Windows checks permissions. Never publish its abandoned host.
    if (startupDir !== undefined && !fs.existsSync(startupDir)) {
      throw new InfrastructureError('SESSION_CLOSED', 'the session launch was cancelled');
    }
    fs.renameSync(temporary, at.file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Reject a redirected, exposed or damaged record without printing its contents. */
export function lookup(at: SessionAddress, scanning = false): Endpoint | undefined {
  try {
    const stat = fs.lstatSync(at.file);
    const secure = process.platform === 'win32'
      ? privateWindowsPath(at.file, 'file')
      : stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
    // A closing host can withdraw its record while Windows verifies the ACL.
    if (!secure && fs.lstatSync(at.file, { throwIfNoEntry: false }) === undefined) return undefined;
    if (stat.isFile() && stat.size <= 4096 && secure) {
      const parsed = Metadata.safeParse(JSON.parse(fs.readFileSync(at.file, 'utf8')));
      if (parsed.success) return endpoint(at, parsed.data);
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || (scanning && (code === 'EACCES' || code === 'EPERM' || code === 'POLICY_DENIED'))) return undefined;
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  // A bad record must not hide other projects or be used to contact a host.
  if (scanning) return undefined;
  throw new ConfigurationError('POLICY_DENIED', `invalid or insecure session record ${at.file}; check its owner and permissions`);
}
