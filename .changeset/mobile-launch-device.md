---
'@e2e-dev/mobile': patch
---

Choose a local device for a [test launch](https://e2e.com/docs/reference/context#launch) on a configured mobile target. Launches skip devices reserved for other workers, even while those workers restart.

```ts
const phone = await launch({ name: 'buyer', target: 'ios', options: { device: 'iPhone 17' } });
```
