---
'e2e': patch
'@e2e-dev/core': patch
---

Add `APIRequestError.kind` to distinguish network failures, refused redirects, timeouts, and caller aborts in `request` calls that reject with `ACTION_FAILED`.

On abort, `error.cause` preserves the original `signal.reason`. e2e keeps it out of failure messages and reports.

```ts
import type { APIRequestError } from 'e2e';

const signal = AbortSignal.timeout(1_000);
try {
  await request.get('/api/export', { signal });
} catch (error) {
  if ((error as APIRequestError).kind !== 'aborted') throw error;
}
```

See [request failures](https://e2e.com/docs/reference/request#telling-failures-apart).
