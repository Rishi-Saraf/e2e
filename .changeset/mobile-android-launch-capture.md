---
'@e2e-dev/mobile': patch
---

Fix `app.open()` failing on an incomplete Android screen capture by retrying the read within the launch timeout without restarting the app.
