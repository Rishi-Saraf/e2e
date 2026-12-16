import os from 'node:os';

/** Keep literal paths and option values intact when a user pastes a command. */
function quote(value: string, shell: 'posix' | 'cmd' | 'powershell'): string {
  if (/^[A-Za-z0-9_./@%+=:,-]+$/u.test(value) && (shell !== 'powershell' || (!value.startsWith('@') && !value.includes(',')))) return value;
  if (shell === 'cmd') return `"${value.replaceAll('"', '""')}"`;
  // PowerShell treats typographic single quotes as delimiters too.
  if (shell === 'powershell') return `'${value.replace(/['\u2018-\u201b]/gu, '$&$&')}'`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The init walkthrough uses cmd.exe on Windows. */
export function shellArgument(value: string): string {
  return quote(value, os.platform() === 'win32' ? 'cmd' : 'posix');
}

/** A session host can serve several shells. Name the Windows shell the hint is for. */
export function rerunCommand(args: readonly string[]): string {
  const windows = os.platform() === 'win32';
  const command = args.map((arg) => quote(arg, windows ? 'powershell' : 'posix')).join(' ');
  return windows ? `use PowerShell to run ${command}` : `run ${command}`;
}
