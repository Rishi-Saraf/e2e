---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Add `kind: 'network'` step events and structured `network` payloads to `report-1` (`report-v1.schema.json`), recording per-step network requests, timing, and redacted 4xx/5xx response bodies in `report.json` and `trace.md`.

- Extended `EngineEvent` (`type: 'network'`) with optional `resourceType`, `durationMs`, `startedAt`, `contentType`, `responseBytes`, and `responseBody`.
- Consecutive identical requests fold together (`count`), registered secrets are redacted before clipping, and per-step and per-attempt quotas reserve headroom for errors.
- Trace pages (`trace.md`) render per-step network logs without duplicating error lines under the step.

#### Migration

Update pinned copies of `report-v1.schema.json` and handle `kind: 'network'` in exhaustive `StepEvent['kind']` checks:

```diff
  switch (event.kind) {
    case 'navigation':
      return renderNavigation(event);
+   case 'network':
+     return renderNetwork(event);
  }
```

See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).
