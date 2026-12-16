---
'@e2e-dev/web': patch
---

Add `chromiumEngine()` to drive local Chromium over the Chrome DevTools Protocol with the `WebEngine` contract.

```ts
import { chromiumEngine } from '@e2e-dev/web';

export default {
  targets: [{ engine: chromiumEngine(), app: { url: 'http://localhost:3000' } }],
};
```

See [chromiumEngine](https://e2e.com/docs/reference/web#chromiumengine).
