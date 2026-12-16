---
'@e2e-dev/mobile': patch
---

Require `device` or `--device` (`E2E_DEVICE`) in CI when more free booted devices match than worker slots, failing with `INVALID_CONFIG` and listing each matching device.

Local runs without `device` now log each selected device's ID alongside its name and list any other free booted devices.
