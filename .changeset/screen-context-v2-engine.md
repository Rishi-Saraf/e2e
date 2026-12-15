---
'@e2e-dev/core': minor
---

**Breaking:** Engines now handle `app.open()` and `app.close()` directly. Replace `EngineSessionHandle.restart` with `openApp` and `closeApp`.

Use `OperationQueue` to serialize operations, `guardKeyboard` to reject secrets, `timeoutOption` to validate timeouts, and `navigationLabel` to omit URL credentials, queries, and fragments from step labels. Import them from `@e2e-dev/core/engine` or `e2e/engine`.

#### Migration

- Accept `ScreenScope` in `EngineSessionHandle.extend`, `customLocator`, and `scopeScreen`. A scope provides queries without whole-screen actions.
- `EngineExtension` is now a type alias with `app` and `keyboard` hooks. Plain objects reject unknown hooks. Class instances may keep their own state. `EngineContextAliases` accepts only `'browser'` and `'device'`.
- Leave the app closed after `EngineStorage.set` and `EngineSessionHandle.reset`.
- The engine entries also export `keyLabel`, `assertScreenLocator`, and `ScreenScope`. Use the new `'lifecycle'` step budget for app operations and `'navigation'` for page transitions. The latter honors the navigation timeout in MCP `run_code`.

```diff
- restart: (call) => session.relaunch(call),
+ openApp: (options, call) => session.open(options, call),
+ closeApp: (call) => session.quit(call),
```

Launch or foreground the app in `openApp`. With `{ restart: true }`, relaunch it and keep storage. Validate custom options here and type them through `EngineExtension`'s `AppType`.

Check the live tab or process on screen reads and actions. If the app is closed, throw a non-retryable `EngineError` with code `INVALID_STATE` so core reports `APP_NOT_OPEN`.
