---
"@e2e-dev/web": patch
---

Fix `BrowserProvider.cdpHeaders()` getting no `request.attemptId` for an attempt-scoped provider (`scope: 'attempt'`), on the first connection and on reconnect, so a provider can pick per-attempt CDP credentials.
