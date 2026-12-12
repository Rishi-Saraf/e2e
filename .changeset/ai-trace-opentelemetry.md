---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Change `--ai-trace` to write OpenTelemetry traces in OTLP JSON. Each test attempt that calls a model gets one trace with its steps, model calls, and tools.

#### Migration

Install the tracing packages next to `ai`. Send the file to an OTLP/HTTP receiver or read it with an OTLP viewer. The old AI SDK devtools format is no longer written.

```diff
+ npm install -D @ai-sdk/otel @opentelemetry/api @opentelemetry/resources @opentelemetry/sdk-trace @opentelemetry/otlp-transformer
  npx e2e run --ai-trace
- npx unbox-ai runs .e2e/ai-trace.json
+ curl -H 'Content-Type: application/json' --data-binary @.e2e/ai-trace.json http://localhost:4318/v1/traces
```
