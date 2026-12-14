---
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

Add macOS native menu bar access (`context.menu`) and native key events (`context.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`.

```ts
const items = await context.menu.items();
await context.menu.click(['File', 'Save']);
await context.keyboard.press('Meta+s', { native: true });
```

Requires macOS Accessibility permission.
