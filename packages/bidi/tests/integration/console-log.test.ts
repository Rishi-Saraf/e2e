/**
 * What a page logs on Chromium reaches the report's app log from a real
 * browser, through the runner and the mapper's DevTools events: console calls
 * whose `%` specifiers the mapper's own formatter cannot fill, an object
 * holding a secret too long for V8's preview, a service worker's line, an
 * error nothing caught, and a thrown string holding a secret with a colon.
 * A service worker's uncaught error is left out, as `web()` leaves it out.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, type RunResult } from 'e2e/runner';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine-entry.ts';
import { BROWSERS } from './browsers.ts';

const SECRET = 'k7Qp2Lx9Vm4Tz8Wc1Rb6Ny3Hd5Fj0Gs'.repeat(6);
const DATABASE = 'postgres://admin:pw@db/app';

const PAGE = `<!doctype html><title>Console</title><p role="status">Idle</p><script>
  console.warn('state', { count: 2, token: '${SECRET}' }, [1, , 3]);
  console.log('%cstack', 'color: red', 'extra');
  console.log('https://example.com/%d0%bf');
  setTimeout(() => { throw new Error('request failed\\n    at checkout line 5'); });
  setTimeout(() => { throw '${DATABASE}'; });
  navigator.serviceWorker.register('/sw.js');
  navigator.serviceWorker.ready.then(() => setTimeout(() => { document.querySelector('p').textContent = 'Done'; }, 500));
</script>`;

const SERVICE_WORKER = `console.log('from the service worker'); setTimeout(() => { throw new Error('service boom'); });`;

// The project sits outside the package, so its test imports this package's `e2e` by URL.
const TEST = `import { expect, test } from '${import.meta.resolve('e2e')}';

test('logs', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('status')).toHaveText('Done');
});
`;

describe.skipIf(!BROWSERS.includes('chromium'))('console output on Chromium', () => {
  let server: Server;
  let project: string;
  let origin: string;
  let result: RunResult;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { 'content-type': request.url === '/sw.js' ? 'text/javascript' : 'text/html' });
      response.end(request.url === '/sw.js' ? SERVICE_WORKER : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    origin = `http://localhost:${String(port)}`;
    project = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-console-'));
    writeFileSync(path.join(project, 'console.e2e.ts'), TEST);
    result = await run({
      cwd: project,
      config: { tests: ['console.e2e.ts'], secrets: { token: SECRET, database: DATABASE }, targets: [{ name: 'chromium', engine: bidi({ browser: 'chromium' }), app: { url: origin } }] },
    });
  });

  afterAll(() => {
    server.close();
    rmSync(project, { recursive: true, force: true });
  });

  it('keeps the browser open and puts each call in the report as Playwright writes it, with the errors nothing caught and a service worker line', () => {
    expect(result.status).toBe('passed');
    const logged = result.report.run.results.flatMap((each) => each.attempts.flatMap((attempt) => attempt.appLog ?? [])).map(({ source, level, text }) => `${source} ${level} ${text}`);
    expect(logged.toSorted()).toEqual(
      [
        `console info %cstack color: red extra (at ${origin}/:3)`,
        `console info https://example.com/%d0%bf (at ${origin}/:4)`,
        `console warning state {count: 2, token: …} [1, empty, 3] (at ${origin}/:2)`,
        `console info from the service worker (at ${origin}/sw.js:1)`,
        // A message line that reads like a frame is taken for the top frame, as web() takes it.
        'error error Error: request failed at checkout line 5',
        'error error <secret:database>',
      ].toSorted(),
    );
  });

  it('puts no part of a secret V8 shortened in a preview in the report', () => {
    const text = JSON.stringify(result.report);
    for (let start = 0; start + 8 <= SECRET.length; start += 1) expect(text).not.toContain(SECRET.slice(start, start + 8));
  });
});
