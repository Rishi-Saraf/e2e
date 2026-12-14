# @e2e-dev/core

Drive a browser, an iOS or Android app, or a Mac app from code.
`@e2e-dev/core` is the engines, `screen`, and agent of
[e2e](https://github.com/e2e-inc/e2e) without the test runner: no config
file, no report, no `expect`. The test runner, `e2e`, is built on it.

## When to use it

| You want to | Use |
| --- | --- |
| Write tests and run them locally and in CI, with reports | [`e2e`](https://www.npmjs.com/package/e2e): `npx e2e init` |
| Give a coding agent a live session on your app | The MCP server: `npx e2e mcp` |
| Drive an app from your own program: a script, a scraper, a bot, test data setup | `@e2e-dev/core` |
| Open a second browser or device inside an `e2e` test | `@e2e-dev/core`, from the test |

## Install

Install it beside an engine: `@e2e-dev/web` for browsers, `@e2e-dev/mobile`
for iOS simulators and Android emulators.

```bash
npm install @e2e-dev/core @e2e-dev/web
```

It needs Node.js 22.22.3 or later on 22.x, or 24.8 or later. The agent also
needs the AI SDK: `npm install ai`.

## Drive a browser

```ts
// prices.ts
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

await using context = await launch(web(), { app: { url: 'https://shop.example.com' } });
await context.screen.navigate('/products/A-1001');
console.log(await context.screen.getByTestId('sale-price').textContent());
```

```bash
node prices.ts
```

`launch` prepares an engine and returns a context: one isolated
client of the app, with `screen`, `agent`, `storage`, and the engine's
members flat on it (`context.cookies()` on a browser). Call `launch` once per user. Use `await using` for each context
to close it at the end of its block. On Node.js 22, call `close()` in a
`finally` block.

TypeScript infers the engine from `launch(web())`. For a helper that uses
browser methods, import `Context` from `@e2e-dev/core` and `WebEngine` from
`@e2e-dev/web/engine`, then use `Context<WebEngine>`. Use plain `Context` for
a helper that works with every engine.

Import engines from their `/engine` entry, as above. That entry needs no
`e2e`.

## Drive an app on a device

```ts
import { launch } from '@e2e-dev/core';
import { mobile } from '@e2e-dev/mobile/engine';

await using context = await launch(mobile({ platform: 'ios' }), {
  app: { bundleId: 'com.example.shop', linkBase: 'https://shop.example.com' },
});
await context.screen.navigate('/products/A-1001');
```

`screen.navigate` opens the app at a path under `linkBase` or a deep link;
`context.app.open()` opens it on its first screen.

## Secrets and saved state

```ts
import { launch, secrets } from '@e2e-dev/core';

await using context = await launch(web(), {
  app: { url: 'https://shop.example.com' },
  secrets: { SHOP_PASSWORD: process.env.SHOP_PASSWORD ?? '' },
});
await context.screen.navigate('/login');
await context.screen.getByLabel('Password').fill(secrets.get('SHOP_PASSWORD'));
// A Blob: restore it with the `storage` option on launch. The same Blob object, in this
// process, carries the secrets to redact, the engine and app that read it, and its expiry; bytes
// reloaded from disk carry none of them.
const signedIn = await context.storage.get();
```

## Let the agent act

```ts
import { gateway } from 'ai';

await using context = await launch(web(), {
  name: 'add-to-cart',
  app: { url: 'https://shop.example.com' },
  agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
  cache: { dir: '.shop-bot/cache' },
});
await context.screen.navigate('/products/A-1001');
await context.agent.act('Add the item to the cart');
await context.screen.getByText('View cart').waitFor();
```

Set `agents` and `cache` on `launch`. Select a named agent with
`{ agent: 'shopper' }` on a call. Give each flow a stable context name to
keep its recordings separate. Closing the context saves verified steps.

## API

| Entry | Exports |
| --- | --- |
| `@e2e-dev/core` | `launch`, `secrets`, `isE2EError`, and the types of a context, `screen`, and locators |
| `@e2e-dev/core/agent` | `defineTool`, `defineExecutor`, `builtInAgent`, and agent, executor and cache types |
| `@e2e-dev/core/engine` | `defineEngine` and the contract an engine implements |

Everything under `@e2e-dev/core/lib/*` is internal to `e2e` and the engines,
and may change in any release.

`launch(engine, options)` takes:

| Option | Default | Meaning |
| --- | --- | --- |
| `app` | - | `url` for `web()`; `bundleId` or `appPath` for `mobile()`, and `linkBase` for `screen.navigate(path)` |
| `name` | default replay scope | Stable identifier for this flow |
| `secrets` | - | Values by name, read with `secrets.get(name)` and redacted from errors and the agent |
| `storage` | - | A `Blob` from `context.storage.get()`, restored into this context. The same `Blob` object carries its secrets, engine and app, and expiry in-process; bytes reloaded from disk carry none |
| `agents` | - | The agents `context.agent` runs: `{ default: { model } }` |
| `cache` | `'off'` | The replay cache of `agent.act` |
| `headed` | `false` | Show the browser window |
| `timeout` | 30000 ms per action, 120000 ms per navigation or restart | One timeout for every operation |
| `signal` | - | Cancels opening and operations on this context. Close it even after aborting. |
| `artifactsDir` | a temp directory | Where screenshots, downloads, and recordings go |
| `cwd` | `process.cwd()` | What paths resolve from |
| `onEvent` | - | What happened outside operations: `notice` progress, such as a browser download, the app's `console`, `pageError`, `network`, `system`, and `navigation` events, and background `error`s |

Each call starts an independent worker, even with the same engine.

```ts
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';

const browser = web();
const app = { url: 'https://shop.example.com' };
await using alice = await launch(browser, { app, name: 'alice' });
await using bob = await launch(browser, { app, name: 'bob' });
```

Closing Alice leaves Bob open.
For parallel launches, use `Promise.allSettled` so you can close every
context that opened even if another failed.
Each close releases its worker and removes its temporary directory.
Pass `artifactsDir` to keep your files.

Check errors with `isE2EError(error)` to read their `code`.

## Docs

- [Guide](https://e2e.com/docs/core): contexts, saved state, secrets,
  errors, and the agent with its replay cache.
- [Reference](https://e2e.com/docs/reference/core): every option and error.
- [screen](https://e2e.com/docs/reference/screen) and
  [context](https://e2e.com/docs/reference/context): what a context holds.
- [Write an engine](https://e2e.com/docs/writing-an-engine): build on
  `@e2e-dev/core/engine`.
