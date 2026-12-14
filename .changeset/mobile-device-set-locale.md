---
'@e2e-dev/mobile': patch
---

Add `context.setLocale(locale)` (`device.setLocale`) to set language and region via BCP 47 tag on iOS simulators and Android 8.0+, restoring the previous locale after the test.

```ts
await context.setLocale('fr-FR');
```
