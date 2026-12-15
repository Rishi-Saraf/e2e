---
'@e2e-dev/mobile': minor
---

**Breaking:** Change `videoTouches` default on `mobile()` from `true` to `false`.

#### Migration

```diff
  mobile({
    platform: 'ios',
+   videoTouches: true,
  })
```
