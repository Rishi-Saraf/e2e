---
'@e2e-dev/web': patch
'@e2e-dev/html-reporter': patch
'@e2e-dev/mobile': patch
---

Add per-step network trace capture in `@e2e-dev/web` and a Network tab in `@e2e-dev/html-reporter`.

- `@e2e-dev/web` captures 2xx/3xx API and document request metadata (`fetch`, `xhr`, `document`, `eventsource`, `ping`), timing, and bounded uncompressed 4xx/5xx response bodies when tracing is enabled (2xx/3xx bodies are never captured).
- `@e2e-dev/html-reporter` renders per-step network rows without duplicating error lines and adds an attempt-level Network tab with `resourceType`/error filters and search.
- `@e2e-dev/mobile` aligns with the updated `@e2e-dev/core/engine` `EngineEvent` network fields.

See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).
