---
'@e2e-dev/eas': patch
---

Add `systemImage` to `expoSimulators()` to pick the Android system image an Expo emulator boots.

```ts
expoSimulators({ device: 'pixel_9', systemImage: 'system-images;android-36;google_apis;x86_64' });
```

See [Options](https://e2e.com/docs/integrations/eas#options).
