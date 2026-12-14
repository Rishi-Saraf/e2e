import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

/*
 * Each test file gets its own temporary directory. `init` sweeps every
 * `e2e-desktop-worker-*` directory under `os.tmpdir()` (and every
 * `e2e-agent-desktop-*` one the agent-desktop engine left), and kills the
 * processes their launch records name: in a shared one, a run of the suite
 * in another checkout, or another test file in this run, would sweep the
 * directories a test plants and expects to find, and a developer's own
 * leftovers from a real desktop run would be swept by `pnpm test`.
 * `os.tmpdir()` reads the platform's temporary directory environment on every call.
 */
const directory = mkdtempSync(path.join(tmpdir(), 'e2e-desktop-tests-'));
if (process.platform === 'win32') {
  process.env.TEMP = directory;
  process.env.TMP = directory;
} else {
  process.env.TMPDIR = directory;
}

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});
