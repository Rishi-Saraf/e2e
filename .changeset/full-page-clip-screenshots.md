---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Add `{ fullPage, clip }` options to `screen.screenshot()` and `expect(screen).toHaveScreenshot()`.

```ts
await screen.screenshot('checkout', { fullPage: true });
await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
```

`clip` works on all PNG screenshot engines; `fullPage` works on `@e2e-dev/web` and `@e2e-dev/electron` (throws `UNSUPPORTED_CAPABILITY` elsewhere). For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports viewport offset.
