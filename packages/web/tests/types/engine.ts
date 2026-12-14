/** Compile-time assertions for the handle `web()` returns: named by this package, accepted wherever an engine handle is. */
import type { EngineHandle } from '@e2e-dev/core/engine';
import { createTest, defineConfig, test as baseTest } from 'e2e';
import { test, web, type WebEngine, type WebExtension } from '../../src/index.ts';
import type { WebEngine as EntryWebEngine } from '../../src/engine-entry.ts';
import type { WebWorkerData } from '../../src/provider.ts';

void (web() satisfies WebEngine);
void (web() satisfies EngineHandle);
void (web() satisfies EngineHandle<WebWorkerData, 'web', WebExtension>);
declare const handle: EngineHandle<WebWorkerData, 'web', WebExtension>;
void (handle satisfies WebEngine);
void (handle satisfies EntryWebEngine);
void (web().platform satisfies 'web');

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
test.beforeAll(({ platform }) => void platform);
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => void context);
const webConfig = { targets: [{ engine: web() }] } as const;
const webConfigTest = baseTest.extend<{}, {}, typeof webConfig>();
webConfigTest('reads the web context', async ({ context }) => { await context.newScreen(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
webConfigTest.beforeAll(({ context }) => void context);

// createTest preserves the web context type on launch().
const createdWebTest = createTest(defineConfig({ targets: [{ engine: web() }] }));
createdWebTest('preserves web context on launch()', async ({ launch }) => {
  const second = await launch({ name: 'second' });
  await second.cookies();
  const other = await launch({ name: 'other', target: 'web', options: { dedicatedProcess: true } });
  await other.cookies();
  await second.newScreen();
  await second.close();
});
