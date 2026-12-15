import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSkillFiles, readSkillOverview, SHIPPED_SKILL_FILES } from '../../src/cli/skill.ts';

describe('the bundled agent skill', () => {
  it('starts with a SKILL.md whose frontmatter names the skill after its directory', () => {
    const [skill, ...rest] = readSkillFiles();
    expect(skill?.relative).toBe('SKILL.md');
    expect(skill?.content).toMatch(/^---\nname: e2e\ndescription: .+\n(?:[ a-z].*\n)*---\n/);
    expect(rest).toEqual([]);
    const description = /^description: (.+)$/m.exec(skill?.content ?? '')?.[1] ?? '';
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toContain(': ');
  });

  it('lists every file it ships among the files the skill has ever shipped, which init and upgrade may remove once retired', () => {
    // Removing a file from the skill keeps its line in SHIPPED_SKILL_FILES, so copies drop it on the next init or upgrade.
    expect(SHIPPED_SKILL_FILES).toEqual(expect.arrayContaining(readSkillFiles().map((file) => file.relative)));
    // Append-only: a line dropped from the list leaves that file in every project's copy for good.
    const shippedBy0_25 = [
      'SKILL.md',
      'references/agent.md',
      'references/bug-bash.md',
      'references/debugging.md',
      'references/explore.md',
      'references/mcp.md',
      'references/running.md',
      'references/setup.md',
      'references/writing-tests.md',
    ];
    expect(SHIPPED_SKILL_FILES).toEqual(expect.arrayContaining(shippedBy0_25));
    expect(new Set(SHIPPED_SKILL_FILES).size).toBe(SHIPPED_SKILL_FILES.length);
  });

  it('ships only SKILL.md and points to the bundled docs under node_modules/e2e/docs/', () => {
    const files = readSkillFiles();
    expect(files.map((file) => file.relative)).toEqual(['SKILL.md']);
    const overview = readSkillOverview() ?? '';
    expect(overview.startsWith('# e2e')).toBe(true);
    expect(overview).not.toContain('\n---\n');
    expect(overview).toContain('node_modules/e2e/docs/');
  });

  it('runs the installed CLI as npx e2e, without --no-install or the scoped package name', () => {
    for (const file of readSkillFiles()) {
      expect(file.content, file.relative).not.toMatch(/--no-install/);
      expect(file.content, file.relative).not.toMatch(/npx @e2edev\/e2e (run|guide)\b/);
    }
  });

  it('writes every consumer skill frontmatter in block style', () => {
    // The Agent Skills validator (skills-ref) parses frontmatter with strictyaml, which rejects `[a, b]` and `{a: b}`.
    const skills = new URL('../../../../skills/', import.meta.url);
    for (const entry of readdirSync(skills, { withFileTypes: true }).filter((dirent) => dirent.isDirectory())) {
      const content = readFileSync(new URL(`${entry.name}/SKILL.md`, skills), 'utf8');
      const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(content)?.[1] ?? '';
      expect(frontmatter, entry.name).toMatch(new RegExp(`^name: ${entry.name}\\n`));
      expect(frontmatter, entry.name).not.toMatch(/(?::|^\s*-)[ \t]*[[{]/m);
    }
  });

  it('links every file of a consumer skill from its SKILL.md', () => {
    // Hermes Agent installs a skill from GitHub as SKILL.md plus the files it links, nothing else.
    const skills = new URL('../../../../skills/', import.meta.url);
    for (const entry of readdirSync(skills, { withFileTypes: true }).filter((dirent) => dirent.isDirectory())) {
      const skill = new URL(`${entry.name}/`, skills);
      const content = readFileSync(new URL('SKILL.md', skill), 'utf8');
      const files = markdownFiles(skill, '').filter((file) => file !== 'SKILL.md');
      for (const file of files) expect(content, `${entry.name}/${file}`).toContain(`](${file})`);
    }
  });
});

/** Every `.md` and `.mdx` file under `dir`, relative to `root`, never descending into `node_modules`. */
function markdownFiles(root: URL, dir: string): string[] {
  return readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    // `docs/ja/`, `docs/zh/`, `docs/cs/`, `docs/es/`, `docs/pt/`, `docs/hi/`,
    // `docs/fr/`, `docs/pl/`, `docs/id/`, `docs/uk/`, `docs/ko/`, `docs/tr/`, and `docs/sw/` translate the docs;
    // the wording these tests hold is the English pages'.
    if (entry.isDirectory()) return ['node_modules', 'ja', 'zh', 'cs', 'es', 'pt', 'hi', 'fr', 'pl', 'id', 'uk', 'ko', 'tr', 'sw'].includes(entry.name) ? [] : markdownFiles(root, `${path}/`);
    return /\.mdx?$/.test(entry.name) ? [path] : [];
  });
}
