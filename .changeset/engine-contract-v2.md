---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': patch
'@e2e-dev/mobile': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
---

**Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` to `app.basicAuth`, and ship engine contract 2.

Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. Only web and mobile keep deprecated aliases (`browser` and `device`). Electron, desktop, and BiDi have none.

#### Migration for tests and configs

```ts
// Before
test('exports a report', async ({ app, screen, browser }) => {
  await app.open('/reports');
  await browser.locator('#export').tap();
  await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});

// After
test('exports a report', async ({ screen, context }) => {
  await screen.navigate('/reports');
  await screen.locator('#export').tap();
  await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
});
```

```ts
// Before: @e2e-dev/core launch()
await launch(web(), { onNotice: (message) => console.log(message) });

// After
await launch(web(), {
  onEvent: (event) => {
    if (event.type === 'notice') console.log(event.message);
  },
});
```

- **`app.basicAuth`**: move `web({ basicAuth })` to `app: { url, basicAuth: { username, password } }` (type `EngineBasicAuth` replaces `WebBasicAuth`; plain passwords must be 6+ chars and are auto-redacted).
- **Test-scoped fixtures**: `screen` and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
- **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close); recordings and saved sessions keyed on app identities miss once and must be re-recorded under `--strict-cache`.
- **Report steps and errors**: step names move to `context.*` (`context.setLocale`, etc.), an open is `app.open`, and a navigation is `screen.navigate`; `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
- **Additional capabilities**: `context.create()` now works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, `launch()` hosts and MCP sessions can share an engine instance, `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args, and `launch()` infers its types from the engine (`EngineContextOf`, `EngineAliasesOf`).

#### Migration for engine authors (engine contract 2)

Clean break from contract 1; see [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):

- **Lifecycle**: `defineEngine` holds only `name`, `version`, `platform`, `validate(app, { fileApp })`, `doctor`, `prepare` (returning JSON `workers`), and optional `start` -> `EngineWorker` -> `worker.open()` -> `EngineSessionHandle`, each disposed with `dispose({ signal, timeoutMs?, reuseSignal? })`. Removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
- **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`); `extend(step, screen)` replaces `fixtures`/`members`; `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with `EngineApp.base`); binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`; progress/unawaited errors use `onEvent`.
