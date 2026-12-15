import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const REPO_SKILL = path.join(PACKAGE_ROOT, '..', '..', 'skills', 'e2e');
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-skill-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the built CLI and the bundled skill', () => {
  it('installs the skill into both agent directories with init --yes', async () => {
    await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir });
    for (const location of ['.agents/skills', '.claude/skills']) {
      const skill = path.join(dir, location, 'e2e', 'SKILL.md');
      expect(existsSync(skill), skill).toBe(true);
      expect(readFileSync(skill, 'utf8')).toBe(readFileSync(path.join(REPO_SKILL, 'SKILL.md'), 'utf8'));
      expect(existsSync(path.join(dir, location, 'e2e', 'references'))).toBe(false);
    }
  });

  it('packs the skill files with the package', async () => {
    const { stdout } = await execFileAsync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: PACKAGE_ROOT });
    const [tarball] = JSON.parse(stdout) as { files: { path: string }[] }[];
    const packed = tarball?.files.map((file) => file.path) ?? [];
    expect(packed).toContain('skills/e2e/SKILL.md');
    expect(packed.some((file) => file.startsWith('skills/e2e/references/'))).toBe(false);
    expect(packed).toContain('dist/cli/skill.js');
    expect(packed).toContain('README.md');
  });

  it('ships the repository README with its relative links pointing at GitHub', () => {
    const readme = readFileSync(path.join(PACKAGE_ROOT, 'README.md'), 'utf8');
    expect(readme).toContain('src="https://raw.githubusercontent.com/e2e-inc/e2e/main/.github/assets/readme-banner.png"');
    expect(readme).not.toMatch(/(src="|href="|\]\()\.\//);
    const relative = readme
      .replaceAll('https://raw.githubusercontent.com/e2e-inc/e2e/main/', './')
      .replaceAll('https://github.com/e2e-inc/e2e/blob/main/', './');
    expect(relative).toBe(readFileSync(path.join(PACKAGE_ROOT, '..', '..', 'README.md'), 'utf8'));
  });
});
