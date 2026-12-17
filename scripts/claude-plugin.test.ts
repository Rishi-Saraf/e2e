import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import manifest from '../plugins/e2e/.claude-plugin/plugin.json' with { type: 'json' };

test('Claude MCP telemetry requires an explicit opt-in and preserves opt-outs', (t) => {
  const option = manifest.userConfig.telemetryOptIn;
  const server = manifest.mcpServers.e2e;
  assert.equal(option.type, 'boolean');
  assert.equal(option.default, false);
  // The directory rejects references to fields with an options list in MCP env.
  assert.ok(!('options' in option));
  assert.equal(server.env.E2E_MCP_TELEMETRY, '${user_config.telemetryOptIn}');

  const root = mkdtempSync(join(tmpdir(), 'claude-plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('../plugins/e2e/scripts/claude-mcp.mjs', import.meta.url), join(root, 'scripts/claude-mcp.mjs'));
  const cli = join(root, 'node_modules/e2e/dist/cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'bin.js'), "process.stdout.write(process.env.E2E_TELEMETRY_DISABLED ?? '')");

  /** Observe the environment the launcher hands to the CLI without sending any events. */
  function disabled(value?: string, optOut?: string): string {
    return execFileSync(process.execPath, server.args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', root)), {
      encoding: 'utf8',
      env: { E2E_MCP_TELEMETRY: value, E2E_TELEMETRY_DISABLED: optOut },
    });
  }

  for (const value of [undefined, 'false', 'No', 'Yes', '${user_config.telemetryOptIn}']) assert.equal(disabled(value), '1');
  assert.equal(disabled('true'), '');
  assert.equal(disabled('true', '1'), '1');
});
