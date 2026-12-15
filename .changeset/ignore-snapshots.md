---
'e2e': patch
'@e2e-dev/core': patch
---

Add `ignoreSnapshots` in `e2e.config.ts` and `e2e run --ignore-snapshots` to skip `toHaveScreenshot` comparisons.

```ts
export default defineConfig({
  ignoreSnapshots: process.platform !== 'linux',
});
```

See [ignoreSnapshots](https://e2e.com/docs/reference/config#ignoresnapshots).
