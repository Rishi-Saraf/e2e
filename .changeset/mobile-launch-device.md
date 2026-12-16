---
'@e2e-dev/mobile': patch
---

Choose a local device for a [test launch](https://e2e.com/docs/reference/context#launch) on a configured mobile target. Launches skip devices held by other workers and clients. Changing the device ID keeps recordings reusable on the same target.

```ts
const phone = await launch({ name: 'buyer', target: 'ios', overrides: { device: 'iPhone 17' } });
```
