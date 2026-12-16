---
'@e2e-dev/core': minor
'@e2e-dev/dom': patch
'e2e': minor
---

**Breaking:** Replace engine-defined fixtures with members on the automation context.

#### Migration

Declare the context once. Tests receive the same `context`, `context.app` and `context.screen` as the `context`, `app` and `screen` fixtures.

```ts
import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';

interface PrinterContext extends ContextBase<'printer'> {
  print(): Promise<void>;
}

type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
```

Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive a bound step factory. Read `call.screenId` in each step. Return `{ screens, primaryId, activeId }` from `screens.list()`.

Implement `navigate` and `back` on the session handle. Extensions cannot replace core screen methods. If your context declares metadata fields, supply the `metadata` object even when every field is optional.

When you need a concurrency limit, return `{ limit }` from `provision()`. Engines reserving devices or browsers receive `demand` and return `resources`. Each runtime receives one JSON-safe `resource` in `start`. Use the opaque `id` from `launch` to name external recordings.

For a context that declares `newScreen()`, implement `screens.open` on every handle. Implement `screens.url` to provide `screen.url()`. Implement `screens.title` for a direct title read, or core uses the title from `screens.list`.

Replace `expectable` and `assertScreenLocator` with ordinary context or screen reads and `expect.poll()` in tests. The runner handles polling, negation and assertion messages. The internal DOM package drops `describeExpectedUrl`.
