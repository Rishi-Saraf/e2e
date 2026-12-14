---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/html-reporter': patch
---

Record per-step network requests with timing and redacted response bodies in traces, `report.json`, and the HTML reporter.

- Extended `EngineEvent` (`type: 'network'`) with optional `resourceType`, `durationMs`, `startedAt`, `contentType`, `responseBytes`, and `responseBody`.
- Added `kind: 'network'` step events with structured `network` details to `report-v1.schema.json`. Consecutive identical requests fold together (`count`), URLs/errors/response bodies are redacted through the secret ledger before clipping, and per-step and per-attempt quotas reserve headroom for errors.
- `@e2e-dev/web` captures 2xx/3xx API and document requests (`fetch`, `xhr`, `document`, `eventsource`, `ping`), timing, and bounded response bodies (failed text-like responses and small JSON) when tracing is enabled, draining in-flight body reads in `flush()`.
- Trace pages (`trace.md`) and `@e2e-dev/html-reporter` render per-step network logs with durations, repeat counts, and redacted response bodies without duplicating error lines under the step, and the HTML reporter adds an attempt-level Network tab with `resourceType`/error filters and search.
