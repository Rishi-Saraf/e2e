---
'@e2e-dev/electron': patch
---

Fix a cancelled video recording start cancelling the shared ffmpeg download for every other concurrent caller. The shared download now keeps running, and a cancelled caller fails with `CANCELLED` instead of `ELECTRON_INSTALL_FAILED`. A download that takes longer than 5 minutes now fails with `ELECTRON_INSTALL_FAILED`, so the next recording starts a fresh one.
