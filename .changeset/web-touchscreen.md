---
"@e2e-dev/web": patch
---

Add `web({ touchscreen: true })` to emulate a touchscreen in Chromium.

Use it to test touch handlers without a mobile device. `tap()` and the other touch verbs send touch input, while `click()` and `dblclick()` stay mouse input. Firefox and WebKit fail with `UNSUPPORTED_CAPABILITY`.

```ts
export default defineConfig({
  targets: [{ name: 'web', engine: web({ touchscreen: true }) }],
});
```

See [touchscreen](https://e2e.com/docs/reference/web#touchscreen).
