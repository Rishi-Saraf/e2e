---
'e2e': minor
---

**Breaking:** Change `--ai-trace` to write OpenTelemetry traces in OTLP JSON. Each test attempt that calls a model gets one trace with its steps, model calls, and tools.

#### Migration

Install `@e2e-dev/otel` and `ai@^7.1.4` before using `--ai-trace`. Without the recorder, the command now exits with code 2 before tests start. Send the file to an OTLP/HTTP receiver or read it with an OTLP viewer. The old AI SDK devtools format is no longer written.

```diff
+ npm install -D @e2e-dev/otel ai@^7.1.4
  npx e2e run --ai-trace
- npx unbox-ai runs .e2e/ai-trace.json
+ curl -H 'Content-Type: application/json' --data-binary @.e2e/ai-trace.json http://localhost:4318/v1/traces
```
