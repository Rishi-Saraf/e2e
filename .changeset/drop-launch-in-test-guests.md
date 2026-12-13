---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Make `launch()` independent of the `e2e` test runner, even inside a test.

The runner no longer closes launched contexts or includes their steps, screenshots, or videos in the test report. Close them with `await using` or `await context.close()`.

#### Migration

For automatic cleanup and reporting, call `context.create()` on the test's `context` fixture. Names can now start with `launch-`.

```diff
- import { launch } from '@e2e-dev/core';
- import { web } from '@e2e-dev/web/engine';
- await using second = await launch(web(), { app: { url: app.baseUrl } });
+ await using second = await context.create({ name: 'second' });
```
