---
'e2e': patch
'@e2e-dev/core': patch
---

Add `expect.toHaveScreenshot` in `e2e.config.ts` to configure default screenshot tolerances (`threshold`, `maxDiffPixels`, `maxDiffPixelRatio`).

```ts
export default defineConfig({
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } },
});
```

See [expect](https://e2e.com/docs/reference/config#expect).
