---
"@e2e-dev/mobile": patch
---

Allow `mobile({ device })` and `e2e run --device` to target a physical device by iOS UDID or Android `adb` serial.

```ts
mobile({ platform: 'ios', device: '00008030-001A2B3C0E12802E' })
```
