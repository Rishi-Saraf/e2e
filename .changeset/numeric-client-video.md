---
'e2e': patch
---

Fix `launch({ name })` overwriting the main recording when the client name matches a video segment number. Video filenames now include `~` before client names of three or more digits, so `001` normally records to `video/~001.webm`.
