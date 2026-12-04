---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** a `request` `headers` object with two keys that differ only in case, such as `Accept` and `accept`, now fails with `INVALID_ARGUMENT`. Before, the last one was sent and the other dropped. Name a header once, or pass `[name, value]` entries to repeat it.
