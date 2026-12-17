---
'@e2e-dev/core': patch
---

Treat server-generated secrets containing punctuation symbols as volatile anchors so one-time passwords and tokens are not recorded as stable `endAnchors`.
