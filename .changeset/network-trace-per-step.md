---
'@e2e-dev/core': patch
'e2e': minor
'@e2e-dev/web': patch
'@e2e-dev/html-reporter': patch
---

**Breaking:** Add `kind: 'network'` step events and structured `network` payloads to `report-1` (`report-v1.schema.json`), recording per-step network requests, timing, and redacted 4xx/5xx response bodies across `report.json`, `trace.md`, and `@e2e-dev/html-reporter`.

- Extended `EngineEvent` (`type: 'network'`) with optional `resourceType`, `durationMs`, `startedAt`, `contentType`, `responseBytes`, and `responseBody`.
- `@e2e-dev/web` captures 2xx/3xx API and document request metadata (`fetch`, `xhr`, `document`, `eventsource`, `ping`), timing, and bounded uncompressed 4xx/5xx response bodies when tracing is enabled (2xx/3xx bodies are never captured).
- Consecutive identical requests fold together (`count`), registered secrets are redacted before clipping, and per-step and per-attempt quotas reserve headroom for errors.
- Trace pages (`trace.md`) and `@e2e-dev/html-reporter` render per-step network logs without duplicating error lines under the step, and the HTML reporter adds an attempt-level Network tab with `resourceType`/error filters and search.

#### Migration

Strict `report-1` consumers validating against an older `report-v1.schema.json` must update their schema copy to accept `kind: 'network'` and the optional `network` object on step events.

See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).
