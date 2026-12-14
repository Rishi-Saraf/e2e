---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Export `BrowserProvider`, lease helpers (`prepareLeases`, `WorkerLeases`, `asBrowserProvider`, `releaseEach`), and `ProviderRecording` types from `@e2e-dev/core/engine` and `e2e/engine` while keeping `@e2e-dev/web` re-exports compatible.
