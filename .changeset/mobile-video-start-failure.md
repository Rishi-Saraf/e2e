---
'@e2e-dev/mobile': patch
---

Fix `screen.startRecording()` and the test's `video` failing with `a video is already recording` for the rest of the test after the device refused to start a recording. A recording the device may have started anyway is still stopped when the test ends.
