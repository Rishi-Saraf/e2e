/** Services on live sessions through the built MCP server. */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { credentials, defineService, secrets } from '../../src/index.ts';
import type { E2EConfig, Service } from '../../src/index.ts';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { freePort } from '../helpers/free-port.ts';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';
import { CONFIG, SERVER, SERVICES, eventLines, recordTool, resolveServiceConfig } from '../helpers/service-project.ts';

const sessionModule = new URL('../../dist/mcp/session.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/mcp/session.ts');
const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));

/**
 * A config on the fake engine whose `alpha` and `beta` services and app
 * command log to `events.log` in `dir`, as `CONFIG` does. The app runs
 * `SERVER` on `port`, so sessions that open on it share one process.
 * `failing` names a service that throws as it starts, or `env` for an env
 * function that throws. `agents` is the config's agents.
 */
function loggingConfig(dir: string, port: number, failing?: string, agents?: E2EConfig['agents']): E2EConfig {
  const log = (line: string): void => appendFileSync(path.join(dir, 'events.log'), `${line}\n`);

  const service = (name: string): Service =>
    defineService({
      async *start() {
        log(`start ${name}`);

        if (name === failing) {
          throw new Error(`${name} is down`);
        }

        yield {
          url: `http://${name}.test`,
          record: (what: string) => {
            log(`${name} record ${what}`);

            return what.length;
          },
        };

        log(`stop ${name}`);
      },
    });

  return {
    services: { alpha: service('alpha'), beta: service('beta') },
    ...(agents === undefined ? {} : { agents }),
    targets: [
      {
        name: 'kiosk',
        engine: createFakeEngine().engine,
        app: {
          url: `http://127.0.0.1:${port}`,
          command: {
            executable: process.execPath,
            args: ['server.cjs'],
            shutdownTimeout: 2000,
            env: ({ services }) => {
              log('env');

              if (failing === 'env') {
                throw new Error('env is down');
              }

              return { PORT: String(port), ALPHA_URL: (services['alpha'] as { url: string }).url };
            },
          },
        },
      },
    ],
  };
}

/** A JSON-RPC message from `e2e mcp`: the answer to the request with `id`, or a notification without one. */
type McpMessage = { readonly id?: number; readonly result?: { readonly isError?: boolean; readonly content: readonly { readonly text: string }[] } };

describe('services', { timeout: 60_000 }, () => {
  const projects: FixtureProject[] = [];

  afterEach(() => {
    for (const project of projects.splice(0)) {
      project.cleanup();
    }
  });

  describe('e2e mcp', () => {
    /**
     * A project with `SERVER` and `files`, and a session host whose sessions
     * load `loggingConfig` fresh from it, as a config file loads. The nth
     * session's config has `agents(n)`, as a config edited between sessions.
     */
    function mcpProject(port: number, files: Readonly<Record<string, string>> = {}, failing?: string, agents?: (load: number) => E2EConfig['agents']) {
      const project = createProject({ 'server.cjs': SERVER, ...files });

      projects.push(project);

      let loads = 0;
      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => {
          const config = loggingConfig(project.dir, port, failing, agents?.(loads));
          loads += 1;

          return { ...resolveServiceConfig(config, { projectRoot: project.dir, env: {}, configPath }), configPath };
        },
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log: () => undefined,
        maxSessions: 2,
      });

      return { project, host };
    }

    /** The id an opening text names. */
    const sessionId = (opening: string): string => /^Session (\S+) open/.exec(opening)?.[1] ?? '';

    /** Calls the `record` tool of session `id` with `what`. */
    const record = (host: InstanceType<typeof SessionHost>, id: string, what: string) => host.call(id, 'record', { what }, { signal: new AbortController().signal });

    it('lists an agent tool built from the services and calls the services through it', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, () => ({ default: { tools: { record: recordTool } } }));

      try {
        const opening = await host.open({});
        const id = sessionId(opening);

        expect(opening).toContain('- record {what}: Records a line through the alpha service.');
        expect(await host.catalog(id, 'record')).toContain('Records a line through the alpha service.');
        expect((await record(host, id, 'from mcp')).content).toEqual([{ type: 'text', text: 'http://alpha.test 8' }]);
      } finally {
        await host.closeAll('done');
      }

      expect(eventLines(project)).toContain('alpha record from mcp');
    });

    it('stops the services it started when a tool factory throws', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, () => ({ default: { tools: { record: () => { throw new Error('alpha is not ready'); } } } }));

      await expect(host.open({})).rejects.toMatchObject({ code: 'INVALID_CONFIG', cause: expect.objectContaining({ message: 'alpha is not ready' }) });
      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop beta', 'stop alpha']);
    });

    it("keeps the services and the tools of an open session when a later session's tool factory throws", async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, undefined, (load) => ({
        default: { tools: { record: load === 0 ? recordTool : () => { throw new Error('alpha is not ready'); } } },
      }));

      try {
        const id = sessionId(await host.open({}));

        await expect(host.open({})).rejects.toMatchObject({ code: 'INVALID_CONFIG', cause: expect.objectContaining({ message: 'alpha is not ready' }) });
        expect((await record(host, id, 'after')).content).toEqual([{ type: 'text', text: 'http://alpha.test 5' }]);
        expect(eventLines(project)).not.toContain('stop alpha');
      } finally {
        await host.closeAll('done');
      }

      expect(eventLines(project).slice(-2)).toEqual(['stop beta', 'stop alpha']);
    });

    it('starts services with the first session on a config file, shares them with the next, and stops them after the last one closes', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      const first = await host.open({});
      const appStart = `app start ${port} http://alpha.test`;

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart]);
      expect(first).toContain('Services: alpha, beta.');

      const second = await host.open({});

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'env']);

      await host.close('done', sessionId(first));

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'env']);

      await host.close('done', sessionId(second));

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'env', 'app stop', 'stop beta', 'stop alpha']);
    });

    it('hands the services to an env function and to a test that open_session runs', async () => {
      const port = await freePort();

      const { project, host } = mcpProject(port, {
        'tests/reads.e2e.ts': `import { test } from 'e2e';
test('reads a service', async ({ services }) => {
  const alpha = services['alpha'] as { url: string; record(what: string): Promise<number> };
  if (alpha.url !== 'http://alpha.test') {
    throw new Error('alpha.url is ' + alpha.url);
  }
  await alpha.record('from the test');
});
`,
      });

      const opening = await host.open({ test: 'tests/reads.e2e.ts' });

      expect(opening).toMatch(/passed/);

      await host.closeAll('done');

      expect(eventLines(project)).toEqual([
        'start alpha',
        'start beta',
        'env',
        `app start ${port} http://alpha.test`,
        'alpha record from the test',
        'app stop',
        'stop beta',
        'stop alpha',
      ]);
    });

    it('hands the services to run_code, whose function calls run in the server process', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      const id = sessionId(await host.open({}));

      const result = await host.call(
        id,
        'run_code',
        { code: "return { url: services.alpha.url, recorded: await services.alpha.record('from run_code') };" },
        { signal: new AbortController().signal },
      );

      await host.closeAll('done');

      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain(String.raw`{\"url\":\"http://alpha.test\",\"recorded\":13}`);
      expect(eventLines(project)).toContain('alpha record from run_code');
    });

    it('lets a service read credentials and secrets while it starts and while it stops', async () => {
      const project = createProject({ 'server.cjs': SERVER });

      projects.push(project);

      const reads: string[] = [];

      const config: E2EConfig = {
        credentials: { admin: { username: 'ada', password: 'admin-password-1' } },
        secrets: { apiKey: 'api-key-value-1' },
        services: {
          inbox: defineService({
            async *start() {
              reads.push(`start ${credentials.user('admin').username} ${secrets.get('apiKey').name}`);
              yield {};
              reads.push(`stop ${credentials.user('admin').username} ${secrets.get('apiKey').name}`);
            },
          }),
        },
        targets: [{ name: 'fake', engine: createFakeEngine().engine, app: FAKE_APP }],
      };

      const host = new SessionHost({
        locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
        loadConfig: async (configPath) => ({ ...resolveServiceConfig(config, { projectRoot: project.dir, env: {}, configPath }), configPath }),
        loadEngineConfig: async () => {
          throw new Error('no engine sessions here');
        },
        env: {},
        headed: false,
        log: () => undefined,
        maxSessions: 1,
      });

      await host.close('done', sessionId(await host.open({})));

      expect(reads).toEqual(['start ada apiKey', 'stop ada apiKey']);
    });

    it('starts the services again for a session that opens after the last one closed', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port);

      await host.close('done', sessionId(await host.open({})));

      const id = sessionId(await host.open({}));
      const result = await host.call(id, 'run_code', { code: "return await services.alpha.record('again');" }, { signal: new AbortController().signal });

      await host.closeAll('done');

      const appStart = `app start ${port} http://alpha.test`;

      expect(result.isError).not.toBe(true);
      expect(eventLines(project)).toEqual([
        'start alpha',
        'start beta',
        'env',
        appStart,
        'app stop',
        'stop beta',
        'stop alpha',
        'start alpha',
        'start beta',
        'env',
        appStart,
        'alpha record again',
        'app stop',
        'stop beta',
        'stop alpha',
      ]);
    });

    /** `e2e mcp` running in `dir` over stdio, with a client that sends requests and tool calls to it. */
    async function mcpServer(dir: string) {
      const server = spawn(process.execPath, [CLI, 'mcp', '--max-sessions', '2'], { cwd: dir, env: { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      const output = { stderr: '' };

      server.stderr.on('data', (chunk: Buffer) => {
        output.stderr += chunk.toString();
      });

      const exited = new Promise<number | null>((resolve) => server.once('exit', resolve));
      const replies = new Map<number, (message: McpMessage) => void>();

      let buffered = '';

      server.stdout.on('data', (chunk: Buffer) => {
        buffered += chunk.toString();

        const lines = buffered.split('\n');

        buffered = lines.pop() ?? '';

        for (const line of lines) {
          const message = JSON.parse(line) as McpMessage;

          if (message.id !== undefined) {
            replies.get(message.id)?.(message);
          }
        }
      });

      let nextId = 0;

      const request = async (method: string, params: object) => {
        nextId += 1;

        const reply = new Promise<McpMessage>((resolve) => replies.set(nextId, resolve));

        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params })}\n`);

        return reply;
      };

      const sendRequest = (method: string, params: object) => {
        nextId += 1;

        const id = nextId;
        const reply = new Promise<McpMessage>((resolve) => replies.set(id, resolve));

        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);

        return { id, reply };
      };

      const notify = (method: string, params: object) => {
        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      };

      const callTool = async (name: string, args: object): Promise<string> => {
        const reply = await request('tools/call', { name, arguments: args });
        const text = reply.result?.content.map((part) => part.text).join('\n') ?? '';

        expect(reply.result?.isError, `${text}\n${output.stderr}`).not.toBe(true);

        return text;
      };

      await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'services', version: '0.0.0' } });

      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      return { server, output, exited, request, sendRequest, notify, callTool };
    }

    /** Holds the app's shutdown until the test releases it. */
    function heldAppProject(port: number, ready: boolean): FixtureProject {
      const project = createProject({
        'services.ts': SERVICES,
        'server.cjs': SERVER.replace("  appendFileSync('events.log', 'app stop\\n');\n  process.exit(0);", `
  appendFileSync('events.log', 'app stopping\\n');
  const timer = setInterval(() => {
    if (!require('node:fs').existsSync('release-stop')) return;
    clearInterval(timer);
    appendFileSync('events.log', 'app stop\\n');
    process.exit(0);
  }, 10);`),
        'e2e.config.ts': CONFIG
          .replace("url: 'http://127.0.0.1:0',", `url: 'http://127.0.0.1:${port}',${ready ? '' : " readyUrl: 'http://127.0.0.1:1/',"}`)
          .replace("PORT: '{port}'", `PORT: '${port}'`)
          .replace('shutdownTimeout: 2000', 'startupTimeout: 60_000, shutdownTimeout: 15_000')
          .replace('  ],', "    { name: 'independent', engine: createFakeEngine().engine },\n  ],"),
      });
      projects.push(project);
      return project;
    }

    it.skipIf(process.platform === 'win32')('frees an unrelated session slot while another app is still stopping', async () => {
      const project = heldAppProject(await freePort(), true);
      const { server, exited, callTool } = await mcpServer(project.dir);

      try {
        const slow = sessionId(await callTool('open_session', { target: 'fake' }));
        const other = sessionId(await callTool('open_session', { target: 'independent' }));
        const closing = callTool('close_session', { session: slow });
        try {
          await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
          await expect(Promise.race([
            callTool('close_session', { session: other }),
            sleep(2_000, 'the unrelated close is still waiting', { ref: false }),
          ])).resolves.toContain(`Session ${other} closed`);
          const next = sessionId(await callTool('open_session', { target: 'independent' }));
          expect(next).toBeTruthy();
          expect(eventLines(project)).not.toContain('app stop');
          expect(eventLines(project)).not.toContain('stop alpha');
        } finally {
          writeFileSync(path.join(project.dir, 'release-stop'), '');
          await closing;
        }
      } finally {
        server.stdin.end();
        expect(await exited).toBe(0);
      }
    });

    it.skipIf(process.platform === 'win32')('stops a cancelled app start before releasing its services on server shutdown', async () => {
      const port = await freePort();
      const project = heldAppProject(port, false);
      const { server, exited, request } = await mcpServer(project.dir);

      try {
        void request('tools/call', { name: 'open_session', arguments: { target: 'fake' } });
        await expect.poll(() => fetch(`http://127.0.0.1:${port}`).then((response) => response.ok, () => false), { timeout: 5_000 }).toBe(true);
        server.stdin.end();
        await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
      } finally {
        writeFileSync(path.join(project.dir, 'release-stop'), '');
        server.stdin.end();
        expect(await exited).toBe(0);
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', `app start ${port} http://alpha.test`, 'app stopping', 'app stop', 'stop beta', 'stop alpha']);
    });

    it.skipIf(process.platform === 'win32')('frees the slot when a queued reopen of a stopping target is cancelled', async () => {
      const port = await freePort();
      const project = heldAppProject(port, true);
      const { server, exited, sendRequest, notify, callTool } = await mcpServer(project.dir);

      try {
        const slow = sessionId(await callTool('open_session', { target: 'fake' }));
        const closing = callTool('close_session', { session: slow });
        try {
          await expect.poll(() => eventLines(project), { timeout: 5_000 }).toContain('app stopping');
          const queued = sendRequest('tools/call', { name: 'open_session', arguments: { target: 'fake' } });
          await expect.poll(() => eventLines(project).filter((line) => line === 'env').length, { timeout: 5_000 }).toBe(2);
          await sleep(100);
          notify('notifications/cancelled', { requestId: queued.id, reason: 'give up waiting on slow stop' });
          let other = '';
          await expect.poll(async () => {
            const reply = await sendRequest('tools/call', { name: 'open_session', arguments: { target: 'independent' } }).reply;
            if (reply.result?.isError === true) return false;
            const text = reply.result?.content.map((part) => part.text).join('\n') ?? '';
            other = sessionId(text);
            return other.length > 0;
          }, { timeout: 2_000 }).toBe(true);
          expect(eventLines(project)).not.toContain('app stop');
          expect(eventLines(project)).not.toContain('stop alpha');
          await callTool('close_session', { session: other });
        } finally {
          writeFileSync(path.join(project.dir, 'release-stop'), '');
          await closing;
        }
      } finally {
        server.stdin.end();
        expect(await exited).toBe(0);
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', `app start ${port} http://alpha.test`, 'app stopping', 'env', 'app stop', 'stop beta', 'stop alpha']);
    });

    it('stops the app and then the services when the client closes stdin with sessions open, and leaves no process behind', async () => {
      const port = await freePort();

      const project = createProject({
        'services.ts': SERVICES,
        'server.cjs': SERVER,
        'e2e.config.ts': CONFIG.replace("url: 'http://127.0.0.1:0'", `url: 'http://127.0.0.1:${port}'`),
      });

      projects.push(project);

      const { server, output, exited, callTool } = await mcpServer(project.dir);

      try {
        const first = sessionId(await callTool('open_session', {}));

        await callTool('open_session', {});

        expect(await callTool('call', { session: first, tool: 'run_code', args: { code: "return await services.alpha.record('over stdio');" } })).toContain('10');

        server.stdin.end();

        expect(await Promise.race([exited, sleep(20_000).then(() => 'running')]), output.stderr).toBe(0);
      } finally {
        if (server.exitCode === null) {
          server.kill('SIGKILL');
        }
      }

      const appStart = `app start ${port} http://alpha.test`;

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'env', appStart, 'env', 'alpha record over stdio', 'app stop', 'stop beta', 'stop alpha']);
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
    });

    it('finishes stopping the services that started before it exits, when the client closes stdin while a service is still starting', async () => {
      const project = createProject({
        'services.ts': `import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineService } from 'e2e';

const log = (line: string) => appendFileSync(new URL('./events.log', import.meta.url), line + '\\n');

export const alpha = defineService({
  async *start() {
    log('start alpha');
    yield { url: 'http://alpha.test' };
    // Longer than the CLI waits for leftover work after the command returns.
    await sleep(3000);
    log('stop alpha');
  },
});

export const beta = defineService({
  async *start({ signal }) {
    log('start beta');
    await sleep(60_000, undefined, { signal });
    yield {};
  },
});
`,
        'server.cjs': SERVER,
        'e2e.config.ts': CONFIG.replace("import { logged } from './services.ts';", "import { alpha, beta } from './services.ts';").replace("services: { alpha: logged('alpha'), beta: logged('beta') },", 'services: { alpha, beta },'),
      });

      projects.push(project);

      const { server, output, exited, request } = await mcpServer(project.dir);

      try {
        void request('tools/call', { name: 'open_session', arguments: {} });

        await expect.poll(() => (existsSync(path.join(project.dir, 'events.log')) ? eventLines(project) : []), { timeout: 20_000 }).toEqual(['start alpha', 'start beta']);

        server.stdin.end();

        expect(await Promise.race([exited, sleep(20_000).then(() => 'running')]), output.stderr).toBe(0);
      } finally {
        if (server.exitCode === null) {
          server.kill('SIGKILL');
        }
      }

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha']);
    });

    it('fails open_session with SERVICE_START_FAILED when a service fails to start, and leaves nothing running', async () => {
      const port = await freePort();
      const { project, host } = mcpProject(port, {}, 'beta');

      await expect(host.open({})).rejects.toMatchObject({ code: 'SERVICE_START_FAILED', message: 'service "beta" failed to start: beta is down' });

      expect(eventLines(project)).toEqual(['start alpha', 'start beta', 'stop alpha']);
      expect(host.isOpen).toBe(false);
    });
  });
});
