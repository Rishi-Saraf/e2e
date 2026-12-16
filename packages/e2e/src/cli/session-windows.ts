/** Windows has no POSIX owner or mode bits. Use the system PowerShell and the .NET Framework ACL APIs. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { envValue } from '@e2e-dev/core/lib/internal/env';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

// Elevated accounts can default to a group owner. Set the user and ACL at creation.
// Never change the permissions of a directory or file we found on disk.
// Keep paths out of PowerShell source, including when LOCALAPPDATA contains special characters.
const VERIFY = String.raw`
$ErrorActionPreference = 'Stop'
$item = $env:E2E_SESSION_ITEM
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$full = [Security.AccessControl.FileSystemRights]::FullControl
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$directory = $env:E2E_SESSION_KIND -eq 'directory'
if ($directory -or $env:E2E_SESSION_KIND -eq 'create-file') {
  if ($directory) {
    $private = [Security.AccessControl.DirectorySecurity]::new()
    $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $full, $inherit, 'None', 'Allow'))
  } else {
    $private = [Security.AccessControl.FileSecurity]::new()
    $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $full, 'Allow'))
  }
  $private.SetOwner($sid)
  $private.SetAccessRuleProtection($true, $false)
  if ($directory) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item))
    [void][IO.Directory]::CreateDirectory($item, $private)
  } else {
    [IO.FileStream]::new($item, 'CreateNew', $full, 'None', 4096, 'None', $private).Dispose()
  }
}
if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
if ($directory) {
  $acl = [IO.Directory]::GetAccessControl($item)
} else {
  $acl = [IO.File]::GetAccessControl($item)
}
if (!$acl.AreAccessRulesProtected) { exit 1 }
$idType = [Security.Principal.SecurityIdentifier]
$rules = $acl.GetAccessRules($true, $true, $idType)
if ($acl.GetOwner($idType) -ne $sid -or $rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if ($rule.IdentityReference -ne $sid -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne $full) { exit 1 }
if ($directory -and ($rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None')) { exit 1 }
exit 0
`;

/** Always use the system copy, even when the project has its own powershell.exe. */
export function windowsPowerShell(): { shell: string; root: string } {
  const root = envValue(process.env, 'SystemRoot') ?? 'C:\\Windows';
  return { root, shell: path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') };
}

/** Fail closed when the system cannot prove the current account has exclusive access. */
export function privateWindowsPath(item: string, kind: 'directory' | 'create-file' | 'file'): boolean {
  const { root, shell } = windowsPowerShell();
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', VERIFY], {
    env: { SystemRoot: root, E2E_SESSION_ITEM: item, E2E_SESSION_KIND: kind },
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  });
  if (result.error) {
    throw new ConfigurationError('POLICY_DENIED', 'Windows PowerShell could not start or timed out. Check that this account can run powershell.exe to verify session permissions.');
  }
  return result.status === 0;
}
