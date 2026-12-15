---
'@e2e-dev/web': patch
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
---

Add `{ within }` to `screen.locator(selector, { within })` to scope CSS or XPath queries inside another locator.

```ts
const price = screen.locator('td.price', { within: row });
```

For engine authors: custom locator expressions accept optional `scope` and `customLocator(screen, expression, { within })` scopes engine locators; `@e2e-dev/web` now requires `@e2e-dev/core` and `e2e` 0.27.0+. See [locator](https://e2e.com/docs/reference/web#locator).
