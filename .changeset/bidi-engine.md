---
'@e2e-dev/bidi': patch
---

Add `@e2e-dev/bidi`, an experimental browser engine driving Chromium and Firefox over W3C WebDriver BiDi.

```ts
import { bidi } from '@e2e-dev/bidi';

export default defineConfig({
  targets: [{ name: 'firefox', engine: bidi({ browser: 'firefox' }), app: { url } }],
});
```

Supports `screen` locators/actions, frames, `agent` steps, masked screenshots, sessions, and core `browser` methods (`locator`, `frameLocator`, `evaluate`, keyboard/mouse, cookies, `setViewport`, tabs, `onDialog`, `expect(browser)`). Routes, clock, video, downloads, permissions, and browser providers are not supported yet.
