/**
 * Generate the plugin manifests from the Codex manifest and pin the MCP
 * launchers to the CLI in the plugin lockfile. Claude caches installs by
 * plugin version, so a skill or launcher update can ship without a CLI release.
 * Use --check in CI to report missing, stale, or removed generated files.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import codexManifest from '../plugins/e2e/.codex-plugin/plugin.json' with { type: 'json' };
import lock from '../plugins/e2e/package-lock.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = join(root, 'plugins/e2e');
const check = process.argv.includes('--check');
const generated = new Map<string, Buffer>();
const maintained = new Set<string>();
const problems: string[] = [];
const consent = `**Before any install or write**, list exact packages, paths and effects (including caches, reports and app data), explain why and wait for an explicit yes. Refusal or silence means read-only. Ask again for new changes.
Use the project's installed e2e version when available. With the plugin, pass \`--skills none --mcp none\` to init. Never add hooks, plugins, marketplaces, global settings or MCP registrations.`;

/** The per-skill Codex UI metadata, maintained in the plugin rather than generated. */
const OPENAI_YAML = 'agents/openai.yaml';

/**
 * Drop ClawHub's `metadata.openclaw` block from a SKILL.md's frontmatter, and
 * `metadata` with it once empty. The Agent Skills spec allows only string
 * metadata values, which awesome-copilot's `vally lint` enforces on the plugin;
 * ClawHub publishes from skills/, so the plugin copy does not need it.
 */
function withoutOpenclaw(markdown: string): string {
  const end = markdown.indexOf('\n---\n', 4);
  const lines = markdown.slice(0, end).split('\n');
  const indent = (line: string) => line.search(/\S/);
  const start = lines.findIndex((line) => /^\s+openclaw:\s*$/.test(line));
  if (start !== -1) {
    let stop = start + 1;
    while (stop < lines.length && (lines[stop]!.trim() === '' || indent(lines[stop]!) > indent(lines[start]!))) stop++;
    lines.splice(start, stop - start);
  }
  const metadata = lines.indexOf('metadata:');
  if (metadata !== -1 && !(indent(lines[metadata + 1] ?? '') > 0)) lines.splice(metadata, 1);
  return lines.join('\n') + markdown.slice(end);
}

/** List files recursively. */
function files(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.isFile() ? [path] : [];
  });
}

/** Remove the directories under `directory` that removing stale files left empty. */
function pruneEmpty(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name);
    pruneEmpty(path);
    if (readdirSync(path).length === 0) rmSync(path, { recursive: true });
  }
}

const skills = readdirSync(join(root, 'skills'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, 'skills', entry.name, 'SKILL.md')))
  .map((entry) => entry.name);

for (const skill of skills) {
  const source = join(root, 'skills', skill);
  for (const path of files(source)) {
    let content = readFileSync(path);
    if (relative(source, path) === 'SKILL.md') {
      const stripped = withoutOpenclaw(content.toString('utf8'));
      if (/^\s*openclaw:/m.test(stripped.slice(0, stripped.indexOf('\n---\n', 4)))) {
        problems.push(`skills/${skill}/SKILL.md: could not strip metadata.openclaw from the plugin copy`);
      }
      const bundled = stripped.replace(/\n---\n\n# .+/, `$&\n\n${consent}`);
      if (bundled === stripped) problems.push(`skills/${skill}/SKILL.md: expected a heading after frontmatter for the consent block`);
      content = Buffer.from(bundled);
    }
    generated.set(join(plugin, 'skills', skill, relative(source, path)), content);
  }
  const yaml = join(plugin, 'skills', skill, OPENAI_YAML);
  maintained.add(yaml);
  if (!existsSync(yaml)) {
    problems.push(`plugins/e2e/skills/${skill}/${OPENAI_YAML} is missing; write one by hand`);
  }
}

/** Serialize a manifest the way the committed files are formatted. */
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

const runner = lock.packages['node_modules/e2e'];
if (lock.packages[''].dependencies.e2e !== runner.version || !/^\d+\.\d+\.\d+$/.test(runner.version)) {
  problems.push('plugins/e2e/package-lock.json must pin the exact installed e2e version');
}
generated.set(join(plugin, 'package.json'), json({ name: 'e2e-plugin', private: true, dependencies: { e2e: runner.version } }));
generated.set(join(plugin, '.claude-plugin/icon.png'), readFileSync(join(plugin, codexManifest.interface.composerIcon)));
generated.set(
  join(plugin, '.claude-plugin/plugin.json'),
  json({
    ...codexManifest,
    description: `Write, run and debug tests. Installs e2e@${runner.version} in Claude's plugin cache and starts its MCP server. Asks before saving a telemetry ID, installing other tools or writing config, skills, tests or reports.`,
    userConfig: {
      telemetryOptIn: {
        type: 'boolean',
        title: 'Share anonymous e2e MCP usage data?',
        description: 'Share usage counts and versions. Enabling this saves a random ID in ~/.config/e2e/telemetry.json.',
        default: false,
      },
    },
    mcpServers: {
      e2e: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/scripts/claude-mcp.mjs', 'mcp'],
        env: { E2E_MCP_TELEMETRY: '${user_config.telemetryOptIn}' },
      },
    },
    interface: undefined,
    displayName: codexManifest.interface.displayName,
    icon: './.claude-plugin/icon.png',
    documentationUrl: 'https://e2e.com/docs',
    privacyPolicyUrl: codexManifest.interface.privacyPolicyURL,
    supportUrl: codexManifest.interface.supportURL,
  }),
);
// Cursor adds a display name and one logo, and shares Codex's path to mcp.json.
generated.set(
  join(plugin, '.cursor-plugin/plugin.json'),
  json({
    ...codexManifest,
    interface: undefined,
    displayName: codexManifest.interface.displayName,
    logo: codexManifest.interface.logo,
  }),
);
// GitHub Copilot reads the Agent Plugins v1.0.0 manifest, which allows only these fields
// and finds skills/ and mcp.json by convention (https://agent-plugins.org/specification).
generated.set(
  join(plugin, 'plugin.json'),
  json({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: codexManifest.name,
    version: codexManifest.version,
    description: codexManifest.description,
    author: codexManifest.author,
    homepage: codexManifest.homepage,
    repository: codexManifest.repository,
    license: codexManifest.license,
    keywords: codexManifest.keywords,
  }),
);
generated.set(join(plugin, 'LICENSE'), readFileSync(join(root, 'LICENSE')));
const server = { command: 'npx', args: ['-y', `e2e@${runner.version}`, 'mcp'] };
// Devin's marketplace card (https://github.com/CognitionAI/devin-marketplace): a description
// without a trailing period, a short one of 40 characters or fewer, a logo path inside the
// plugin, a category as the keyword, and the MCP server inline.
generated.set(
  join(plugin, '.devin-plugin/plugin.json'),
  json({
    name: codexManifest.name,
    version: codexManifest.version,
    displayName: codexManifest.interface.displayName,
    description: codexManifest.description.replace(/\.$/, ''),
    shortDescription: codexManifest.interface.shortDescription,
    homepage: codexManifest.homepage,
    repository: codexManifest.repository,
    logo: codexManifest.interface.logo.replace(/^\.\//, ''),
    keywords: ['Development Tools'],
    mcpServers: { e2e: server },
  }),
);
// The Agent Plugins MCP config Copilot finds by convention and Codex and Cursor reach by
// path: its own $schema and an explicit transport type, both of which Codex ignores.
generated.set(
  join(plugin, 'mcp.json'),
  json({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { e2e: { type: 'stdio', ...server } },
  }),
);

const stale: string[] = [];
for (const path of files(join(plugin, 'skills'))) {
  if (generated.has(path) || maintained.has(path)) continue;
  stale.push(relative(root, path));
  if (!check) rmSync(path);
}
if (!check) pruneEmpty(join(plugin, 'skills'));
for (const [path, content] of generated) {
  if (existsSync(path) && readFileSync(path).equals(content)) continue;
  stale.push(relative(root, path));
  if (!check) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

if (check && stale.length > 0) {
  problems.push(`Plugin files are out of date; run pnpm plugins:sync:\n${stale.join('\n')}`);
}
if (problems.length > 0) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`e2e plugin: ${check ? 'checked' : 'synced'} ${generated.size} generated files\n`);
}
