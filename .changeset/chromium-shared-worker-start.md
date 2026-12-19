---
"@e2e-dev/web": patch
---

Fix a `SharedWorker` never starting on Chromium, which left the page waiting for its first message.
