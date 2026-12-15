---
'e2e': patch
---

Add `telemetry: false` in `e2e.config.ts` to disable anonymous usage telemetry project-wide.

```ts
export default defineConfig({
  telemetry: false,
  targets: [/* ... */],
});
```

See [telemetry](https://e2e.com/docs/reference/config#telemetry).
