---
'@e2e-dev/desktop': patch
---

Add `desktop({ attach: true })` to attach to an already-running macOS app without quitting it on close.

```ts
desktop({ attach: true })
```

macOS-only; requires `e2e` and `@e2e-dev/core` 0.27.0+.
