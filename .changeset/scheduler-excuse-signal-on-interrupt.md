---
'e2e': patch
---

Treat a worker killed by `SIGINT`, `SIGTERM`, `SIGHUP`, or `SIGKILL` after the run's interrupt signal fired as an interruption instead of emitting `WORKER_EXIT` and `WORKER_CRASH`.
