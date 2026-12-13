---
'e2e': patch
---

Add `createTest(config)` to infer target, platform, and service fixture types from `e2e.config.ts`.

`e2e init` now generates a typed `test` alongside each new config. Existing imports from `e2e` or an engine package keep working.

```ts
// tests/e2e-fixtures.ts
import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
```

See [`createTest`](https://e2e.com/docs/reference/test#createtest).
