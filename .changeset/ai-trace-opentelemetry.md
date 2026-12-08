---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** `--ai-trace` writes OpenTelemetry traces instead of an AI SDK devtools database. `ai-trace.json` is now one line of OTLP JSON attributed by the OpenTelemetry GenAI semantic conventions, so any OpenTelemetry backend reads it: post it to an OTLP/HTTP endpoint (`/v1/traces`) as is. Each test attempt that calls the model is one trace: the attempt, a span per agent step, and under it the spans of the AI SDK's OpenTelemetry integration: `invoke_agent <model>` per generation, `step <n>` per round, `chat <model>` per model call (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.definitions`, `gen_ai.usage.*`), and `execute_tool <tool>` per tool the agent ran. `--ai-trace` now needs four optional peers installed: `@ai-sdk/otel` at the release that matches your `ai` version, `@opentelemetry/api`, `@opentelemetry/sdk-trace`, and `@opentelemetry/otlp-transformer`. It fails the run with a configuration error when one is missing. A tool that reads the old `{ runs, steps }` shape, such as unbox-ai, no longer opens the file.
