#!/usr/bin/env node
import nodeModule from 'node:module';
import { onBun, unsupportedRuntimeMessage } from '../internal/runtime.ts';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { ignoreBrokenPipes } from './broken-pipe.ts';
import type { DoctorReport } from './doctor.ts';

/** Whether `args` ask for `e2e doctor --json`, which a host parses even when the runtime is refused. */
function wantsDoctorJson(args: readonly string[]): boolean {
  return args[0] === 'doctor' && args.includes('--json');
}

ignoreBrokenPipes([process.stdout, process.stderr]);

// Checked before the CLI module loads: that module and its dependencies are
// what an old runtime would fail on, with a stack trace instead of a sentence.
const unsupported = unsupportedRuntimeMessage();
if (unsupported !== undefined) {
  if (wantsDoctorJson(process.argv.slice(2))) {
    const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');
    const report: DoctorReport = { schemaVersion: 'doctor-1', version, ok: false, checks: [{ id: 'node', status: 'fail', message: unsupported }] };
    // Exits once the report is flushed: a host reading a pipe would otherwise get it cut short.
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, resolve));
  } else {
    process.stderr.write(`${unsupported}\n`);
  }
  process.exit(2);
}

if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');
  process.stdout.write(`${version}\n`);
} else {
  if (!onBun) nodeModule.enableCompileCache?.();

  const { main } = await import('./index.ts');
  await main(process.argv);
  const { exitAfterGrace, exitIfStopped } = await import('./run-output.ts');
  await exitIfStopped();
  exitAfterGrace();
}
