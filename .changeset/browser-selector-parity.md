---
'@e2e-dev/bidi': patch
---

Add Playwright-compatible selector syntax (`>>`, `text=`, `nth=`, `visible=`, `xpath=`, `:has-text()`), `screen.locator(selector, { within })`, ARIA role visibility and mixed-state parity, and unlimited `locate` scans.

```ts
const item = screen.locator('p', { within: screen.locator('section') });
```

Invalid selectors now fail with `INVALID_LOCATOR`. See [Screen](https://e2e.com/docs/reference/screen).
