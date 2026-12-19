---
'@e2e-dev/web': minor
---

**Breaking:** Require `ok` and `statusText` on `WebResponse` and `PageResponse`.

#### Migration

Update custom responses and test doubles. Use an empty string when the server sends no reason phrase.

```diff
  return {
    status,
+   ok: status >= 200 && status <= 299,
+   statusText: message ?? '',
```
