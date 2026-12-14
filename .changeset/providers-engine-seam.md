---
'@e2e-dev/browser-run': patch
'@e2e-dev/e2b': patch
'@e2e-dev/kernel': patch
'@e2e-dev/lightpanda': patch
'@e2e-dev/moli': patch
'@e2e-dev/notte': patch
'@e2e-dev/revyl': patch
'@e2e-dev/smol': patch
'@e2e-dev/testmu': patch
---

Import `BrowserProvider` types and `releaseEach` from `e2e/engine` and mark `@e2e-dev/web` as an optional peer dependency so hosted browser providers work with any compatible browser engine.
