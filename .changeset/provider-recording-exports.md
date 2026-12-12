---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/kernel': patch
'@e2e-dev/revyl': patch
'@e2e-dev/browserstack': patch
'@e2e-dev/testmu': patch
---

Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`.
