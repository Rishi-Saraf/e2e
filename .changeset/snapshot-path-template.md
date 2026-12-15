---
'e2e': patch
'@e2e-dev/core': patch
---

Add `snapshotPathTemplate` in `e2e.config.ts` to customize where `toHaveScreenshot` stores baseline screenshots.

```ts
export default defineConfig({
  snapshotPathTemplate: '__screenshots__/{testFilePath}/{arg}-{target}{ext}',
});
```

See [snapshotPathTemplate](https://e2e.com/docs/reference/config#snapshotpathtemplate).
