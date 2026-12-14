/**
 * The agent's `navigate` tool runs on browser targets (`app.url`) and device
 * targets (`app.linkBase`). Core hands the URL to the engine's `navigate` as
 * written; the engine resolves it and enforces its scheme policy.
 */
import { describe, expect, it } from 'vitest';
import { resolveNavigationUrl } from '@e2e-dev/core/engine';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { normalizeBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

interface RunNavigateOptions {
  readonly app?: { readonly url?: string; readonly bundleId?: string; readonly linkBase?: string };
  readonly pinned?: boolean;
  readonly navigateUrl?: string;
  /** What the engine's `navigate` opens for the URL core hands it; a throw is the engine refusing it. */
  readonly resolve?: (url: string) => string;
}

/** A browser engine's rule, as `web()` and `bidi()` apply it: `resolveNavigationUrl` against the app's URL. */
function browserResolver(appUrl: string | undefined): (url: string) => string {
  const base = appUrl === undefined ? undefined : normalizeBaseUrl(appUrl);
  return (url) => resolveNavigationUrl(url, base).url;
}

async function runNavigate(options: RunNavigateOptions) {
  const navigated: string[] = [];
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: options.pinned ? 'ios' : 'web',
    ...(options.pinned ? { validate: (app) => (typeof app['bundleId'] === 'string' ? { appIdentity: app['bundleId'] } : undefined) } : {}),
    start: startWith({
      observe: async () => snapshot([]),
      navigate: async ({ url }) => { navigated.push(options.resolve === undefined ? url : options.resolve(url)); },
      ...(options.pinned ? { restart: async () => undefined } : {}),
    }),
  });
  let turn = 0;
  const model = installFakeLoopModel(() => {
    turn += 1;
    if (turn === 1 && options.navigateUrl !== undefined) {
      return [{ toolName: 'navigate', input: { url: options.navigateUrl } }];
    }
    return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
  });
  const { fixtures, steps } = await attemptFixtures(engine, {
    config: { agents: { default: { model } } },
    ...(options.app === undefined ? {} : { app: options.app }),
  });
  await fixtures.agent.act('open the screen');
  const action = steps.completed()[0]?.events?.find((event) => event.kind === 'engine');
  return {
    toolNames: loopCalls[0]?.toolNames ?? [],
    navigated,
    toolResult: loopCalls[1]?.lastToolResult ?? '',
    action,
  };
}

describe('agent navigate tool', () => {
  it('is offered on both browser targets and device targets that declare navigate', async () => {
    expect((await runNavigate({ app: { url: 'http://127.0.0.1:9' } })).toolNames).toContain('navigate');
    expect((await runNavigate({ pinned: true, app: { bundleId: 'com.example.app' } })).toolNames).toContain('navigate');
    expect((await runNavigate({ pinned: true, app: { bundleId: 'com.example.app', linkBase: 'myapp://' } })).toolNames).toContain('navigate');
  });

  it('hands a device engine the URL as written, trimmed, and records it as given', async () => {
    const app = { bundleId: 'com.example.app', linkBase: 'myapp://' };
    const relative = await runNavigate({ pinned: true, app, navigateUrl: ' /orders/42 ' });
    expect(relative.navigated).toEqual(['/orders/42']);
    expect(relative.action).toMatchObject({ kind: 'engine', detail: 'navigate to "/orders/42"' });

    const absolute = await runNavigate({ pinned: true, app, navigateUrl: 'myapp://orders/42?tab=items' });
    expect(absolute.navigated).toEqual(['myapp://orders/42?tab=items']);
    expect(absolute.action).toMatchObject({ kind: 'engine', detail: 'navigate to "myapp://orders/42?tab=items"' });
  });

  it("records a browser URL on the app's origin without that origin, so replay opens it wherever the app runs", async () => {
    const appUrl = 'http://127.0.0.1:9/app/';
    const sameOrigin = await runNavigate({ app: { url: appUrl }, resolve: browserResolver(appUrl), navigateUrl: 'http://127.0.0.1:9/app/orders' });
    expect(sameOrigin.navigated).toEqual(['http://127.0.0.1:9/app/orders']);
    expect(sameOrigin.action).toMatchObject({ kind: 'engine', detail: 'navigate to "/app/orders"' });

    const relative = await runNavigate({ app: { url: appUrl }, resolve: browserResolver(appUrl), navigateUrl: 'orders' });
    expect(relative.navigated).toEqual(['http://127.0.0.1:9/app/orders']);
    expect(relative.action).toMatchObject({ kind: 'engine', detail: 'navigate to "orders"' });
  });

  it("reports the engine's refusal to the model as a failed navigate", async () => {
    const appUrl = 'http://127.0.0.1:9';
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'view-source:file:///etc/passwd', 'myapp://orders/42']) {
      const denied = await runNavigate({ app: { url: appUrl }, resolve: browserResolver(appUrl), navigateUrl: bad });
      expect(denied.navigated, bad).toEqual([]);
      expect(denied.toolResult, bad).toContain('POLICY_DENIED');
      expect(denied.action, bad).toMatchObject({ kind: 'engine', status: 'failed', code: 'POLICY_DENIED' });
    }

    const noAppUrl = await runNavigate({ resolve: browserResolver(undefined), navigateUrl: '/orders/42' });
    expect(noAppUrl.navigated).toEqual([]);
    expect(noAppUrl.toolResult).toContain('needs an app URL');
  });

  it('refuses a URL with credentials before the engine, so they never reach the step log or the cache', async () => {
    for (const app of [{ bundleId: 'com.example.app', linkBase: 'https://shop.example.com' }, { bundleId: 'com.example.app' }]) {
      const denied = await runNavigate({ pinned: true, app, navigateUrl: 'https://user:hunter22@shop.example.com/a' });
      expect(denied.navigated).toEqual([]);
      expect(denied.toolResult).toContain('POLICY_DENIED');
      expect(JSON.stringify(denied.action ?? {})).not.toContain('hunter22');
    }
    const web = await runNavigate({ app: { url: 'http://127.0.0.1:9' }, navigateUrl: 'http://user:hunter22@127.0.0.1:9/a' });
    expect(web.navigated).toEqual([]);
    expect(web.toolResult).toContain('POLICY_DENIED');
  });

  it('refuses scheme-relative credentials too, whatever base the app has', async () => {
    const appUrl = 'http://127.0.0.1:9/app/';
    for (const options of [
      { app: { url: appUrl }, resolve: browserResolver(appUrl) },
      { resolve: browserResolver(undefined) },
      { pinned: true, app: { bundleId: 'com.example.app', linkBase: 'https://shop.example.com' } },
    ]) {
      const denied = await runNavigate({ ...options, navigateUrl: ' //user:hunter22@shop.example.com/a ' });
      expect(denied.navigated).toEqual([]);
      expect(denied.toolResult).toContain('POLICY_DENIED');
      expect(JSON.stringify(denied.action ?? {})).not.toContain('hunter22');
    }
  });
});
