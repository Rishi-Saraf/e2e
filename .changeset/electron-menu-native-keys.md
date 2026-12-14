---
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

Add macOS native menu bar access (`app.menu`) and native key events (`screen.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`.

```ts
const items = await app.menu.items();
await app.menu.click(['File', 'Save']);
await screen.keyboard.press('Meta+s', { native: true });
```

Requires macOS Accessibility permission.
