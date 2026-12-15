---
'@e2e-dev/mobile': patch
---

Fix `client.dispose()` silently leaving an extra mobile device in use. It now reports session close failures, and the worker retries at teardown.
