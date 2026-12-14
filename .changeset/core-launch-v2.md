---
'@e2e-dev/core': minor
---

**Breaking:** Change `launch()` to return the first `Context<Engine>` directly. Close each context independently, including those you open with `create()`. The last close releases the worker and removes the temporary artifacts directory.

Import `Context` from `@e2e-dev/core` for launched contexts with `storage`. The test fixture uses `Context` from `e2e` (also exported as `TestContext`) and the `launch` fixture accepts a required name and optional saved session.

#### Migration

```diff
- import { launch } from '@e2e-dev/core';
- await using host = await launch(web(), { app: { url }, secrets: { PASSWORD } });
- await using session = await host.newSession();
- await session.app.open('/login');
- await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
+ import { launch, secrets } from '@e2e-dev/core';
+ await using context = await launch(web(), { app: { url }, secrets: { PASSWORD } });
+ await context.screen.navigate('/login');
+ await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

Configure named agents and replay on `launch()`. Each context records verified steps under its name.

```diff
- const agent = createAgent(session, { model, cache });
- await agent.act('Apply the coupon', { cacheKey: 'checkout' });
+ await using root = await launch(web(), { app: { url }, agents: { default: { model } }, cache });
+ await using checkout = await root.create({ name: 'checkout' });
+ await checkout.screen.navigate('/cart');
+ await checkout.agent.act('Apply the coupon');
+ await checkout.screen.getByText('Discount applied').waitFor();
```

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `Context` |
| `NewSessionOptions`, `host.newSession()` | `ContextOptions`, `context.create()` |
| `session.saveState()`, `SessionState`, `SessionStateKeyOptions` | `context.storage.get()`, then `launch({ storage })` or `create({ storage })` |
| `newSession({ state })` | `create({ storage })`, `launch({ storage })` |
| `SessionState.export({ key })`, `SessionState.import(data, { key })` | the plaintext `Blob`: encrypt it yourself before you write it anywhere. Bytes read back restore with no secrets to redact. |
| `session.context.name`, `session.context.target` | none: a `launch()` context has neither. `context.platform` names the platform. |
| `host.secret()` | `secrets.get(name)` |
| `createAgent()`, `CreateAgentOptions` | `context.agent`, `AgentConfig` |
| `act({ cacheKey })` | `context.create({ name })` |
| `LaunchApp` | `AppConfig` |
| `Expectable`, `WebResponse` | Import from `@e2e-dev/core/engine` or `e2e`. |
| `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
| `session.setDefaultTimeout()` | `launch({ timeout })` |
| `launch({ env })`, `launch({ handleSignals })` | `process.env`, and your own `SIGINT` handler that aborts `launch({ signal })` |
| deprecated aliases on a session, such as `session.browser` | the engine's members on `context` |
