import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import type { AgentToolFactory } from '@e2e-dev/core/lib/types';
import type { FixtureProject } from './run-project.ts';

const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
export const { resolveConfig: resolveServiceConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

/** An app that logs its start, with `PORT` and `ALPHA_URL`, and its stop, then serves on `PORT`. */
export const SERVER = `const { appendFileSync } = require('node:fs');
appendFileSync('events.log', 'app start ' + process.env.PORT + ' ' + process.env.ALPHA_URL + '\\n');
process.on('SIGTERM', () => {
  appendFileSync('events.log', 'app stop\\n');
  process.exit(0);
});
require('node:http').createServer((_request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');
`;

/** A service module for file-backed configs: each service logs its start, its calls, and its stop to `events.log`. */
export const SERVICES = `import { appendFileSync } from 'node:fs';
import { defineService } from 'e2e';

const log = (line: string) => appendFileSync(new URL('./events.log', import.meta.url), line + '\\n');

export const logged = (name: string) =>
  defineService({
    async *start() {
      log('start ' + name);
      yield {
        url: 'http://' + name + '.test',
        record: (what: string) => {
          log(name + ' record ' + what);
          return what.length;
        },
        fail: () => {
          throw new TypeError(name + ' is down');
        },
      };
      log('stop ' + name);
    },
  });
`;

export const CONFIG = `import { appendFileSync } from 'node:fs';
import { defineConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';
import { logged } from './services.ts';

export default defineConfig({
  workers: 2,
  services: { alpha: logged('alpha'), beta: logged('beta') },
  targets: [
    {
      name: 'fake',
      engine: createFakeEngine().engine,
      app: {
        url: 'http://127.0.0.1:0',
        command: {
          executable: ${JSON.stringify(process.execPath)},
          args: ['server.cjs'],
          shutdownTimeout: 2000,
          env: ({ services }) => {
            appendFileSync(new URL('./events.log', import.meta.url), 'env\\n');
            return { PORT: '{port}', ALPHA_URL: services.alpha.url };
          },
        },
      },
    },
  ],
});
`;

/** The lines of `events.log` in the project. */
export const eventLines = (project: Pick<FixtureProject, 'dir'>): string[] => readFileSync(path.join(project.dir, 'events.log'), 'utf8').trim().split('\n');

/** A tool factory whose tool reads the `alpha` service's URL and records `what` through it. */
export const recordTool: AgentToolFactory = ({ services }) => {
  const alpha = services['alpha'] as { url: string; record(what: string): Promise<number> };

  return defineTool(
    { description: 'Records a line through the alpha service.', inputSchema: z.object({ what: z.string() }), execute: async ({ what }) => `${alpha.url} ${await alpha.record(what)}` },
    { mutates: false },
  );
};

/** A config file whose agent records through the `alpha` service of `./services.ts`, on the fake engine with no app command. */
