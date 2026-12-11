---
"@e2e-dev/electron": patch
---

Add `electron({ touchscreen: true })` to emulate a touchscreen in every window of an Electron app.

Use it to test touch handlers in desktop Electron apps. `tap()` and the other touch verbs send touch input, while `click()` and `dblclick()` stay mouse input.

```ts
export default defineConfig({
  targets: [{ name: 'electron', engine: electron({ touchscreen: true }) }],
});
```

See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).
