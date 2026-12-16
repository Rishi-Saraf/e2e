---
'@e2e-dev/web': patch
---

Set `web({ dedicatedProcess: true })` to give each test client its own local browser process. By default, clients share the browser and keep separate cookies and storage.

To give one client its own process, pass `overrides` to the [`launch` fixture](https://e2e.com/docs/reference/context#launch). Switching process isolation keeps existing recordings reusable.

```ts
const bob = await launch({ name: 'bob', overrides: { dedicatedProcess: true } });
```
