---
"@e2e-dev/web": patch
---

Fix a Chromium reconnect to a persistent remote browser (`connect.reconnectEndpoint` or an attempt-scoped `BrowserProvider`) leaving its new CDP WebSocket open when the call ran out of time while the reconnect was still setting up. The same now holds for the first connection.
