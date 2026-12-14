---
'@e2e-dev/web': patch
---

Set `web({ dedicatedProcess: true })` to give each test client its own local browser process. By default, clients share the browser and keep separate cookies and storage.

Customize a [test launch](https://e2e.com/docs/reference/context#launch) with `options`. Web accepts `viewport` and `dedicatedProcess`.

```ts
const bob = await launch({ name: 'bob', options: { dedicatedProcess: true } });
```
