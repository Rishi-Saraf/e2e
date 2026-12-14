---
'@e2e-dev/e2b': patch
'@e2e-dev/limrun': patch
'@e2e-dev/revyl': patch
'@e2e-dev/testmu': patch
'@e2e-dev/browserstack': patch
---

Bump agent-device, `@agent-device/revyl`, and `@agent-device/testmu` to 0.22.0. `@e2e-dev/e2b`, `@e2e-dev/limrun`, `@e2e-dev/revyl`, and `@e2e-dev/testmu` match their agent-device to the engine's, so they now need `@e2e-dev/mobile` 0.14.0 or newer, the first release that runs 0.22.0.

agent-device 0.22 no longer bundles the BrowserStack and Limrun providers. `@e2e-dev/browserstack` now depends on `@agent-device/browserstack` and `@e2e-dev/limrun` on `@agent-device/limrun`, at the engine's version, and each lease's daemon loads the plugin from a home of its own. `@e2e-dev/browserstack` now needs `@e2e-dev/mobile` 0.14.0 or newer.
