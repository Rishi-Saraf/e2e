---
'@e2e-dev/smol': patch
---

Reject attempt-scoped browser leases without an `attemptId` before starting a machine. The web engine supplies the ID automatically.
