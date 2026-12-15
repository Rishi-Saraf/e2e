#!/usr/bin/env node
import { createRequire } from 'node:module';

if (process.argv[2] === 'session') {
  // The browser installer re-reads process.argv, even when the client gets parsed arguments.
  process.argv.splice(2, 1);
  const require = createRequire(import.meta.url);
  const { parseArgs, program } = require('playwright-session-core/lib/tools/cli-client/program') as {
    parseArgs(argv: string[]): { json?: boolean };
    program(options: { args: object; embedderVersion: string }): Promise<void>;
  };
  const argv = process.argv.slice(2);
  let json = argv.includes('--json');
  try {
    const args = parseArgs(argv);
    json = Boolean(args.json);
    await program({ args, embedderVersion: '0.1.26' });
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    if (json) process.stdout.write(`${JSON.stringify({ isError: true, error }, null, 2)}\n`);
    else process.stderr.write(`${error}\n`);
    process.exitCode = 1;
  }
} else {
  const { main } = await import('./cli.ts');
  process.exitCode = await main(process.argv.slice(2));
}
