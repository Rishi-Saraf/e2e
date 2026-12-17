---
'@e2e-dev/desktop': patch
---

Fix a desktop context losing its app when it opened while the previous context was still closing.

The screen now stays taken until the previous context has restored the clipboard and quit its app. An open before then fails with `UNSUPPORTED_CAPABILITY`.
