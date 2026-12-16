---
'@e2e-dev/mobile': patch
---

Fix `context.setOrientation()` on local Android 12+ devices when the foreground activity uses a sensor-driven `screenOrientation` such as `fullSensor`, `sensor`, `sensorLandscape`, or `sensorPortrait`.

The engine now enables `wm fixed-to-user-rotation` before rotating sensor-driven activities, restores the previous mode when the attempt ends, and explains sensor-driven orientation failures clearly when local `adb` override is unavailable.
