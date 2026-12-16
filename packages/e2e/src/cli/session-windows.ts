/** Windows has no POSIX owner or mode bits. Use the system PowerShell and the .NET Framework ACL APIs. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { envValue } from '@e2e-dev/core/lib/internal/env';

// Supply the protected ACL at creation, never widen or repair an existing directory.
// Keep paths out of PowerShell source, including when LOCALAPPDATA contains special characters.
const VERIFY = String.raw`
$ErrorActionPreference = 'Stop'
$item = $env:E2E_SESSION_ITEM
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$full = [Security.AccessControl.FileSystemRights]::FullControl
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$directory = $env:E2E_SESSION_KIND -eq 'directory'
if ($directory) {
  $private = [Security.AccessControl.DirectorySecurity]::new()
  $private.SetOwner($sid)
  $private.SetAccessRuleProtection($true, $false)
  $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $full, $inherit, 'None', 'Allow'))
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item))
  [void][IO.Directory]::CreateDirectory($item, $private)
}
if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
if ($directory) {
  $acl = [IO.Directory]::GetAccessControl($item)
  if (!$acl.AreAccessRulesProtected) { exit 1 }
} else {
  $acl = [IO.File]::GetAccessControl($item)
}
$idType = [Security.Principal.SecurityIdentifier]
$rules = $acl.GetAccessRules($true, $true, $idType)
if ($acl.GetOwner($idType) -ne $sid -or $rules.Count -ne 1) { exit 1 }
$rule = $rules[0]
if ($rule.IdentityReference -ne $sid -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne $full) { exit 1 }
if ($directory -and ($rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne 'None')) { exit 1 }
exit 0
`;

/** Fail closed when the system cannot prove the current account has exclusive access. */
export function privateWindowsPath(item: string, kind: 'directory' | 'file'): boolean {
  const root = envValue(process.env, 'SystemRoot') ?? 'C:\\Windows';
  const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', VERIFY], {
    env: { SystemRoot: root, E2E_SESSION_ITEM: item, E2E_SESSION_KIND: kind },
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  });
  return !result.error && result.status === 0;
}
