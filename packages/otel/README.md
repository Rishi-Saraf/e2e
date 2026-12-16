# @e2e-dev/otel

Record AI calls from [e2e](https://e2e.com) tests as OpenTelemetry traces.
Install this package alongside `e2e` and `ai@^7.1.4`.

```sh
npm install -D @e2e-dev/otel ai@^7.1.4
npx e2e run --ai-trace
```

The runner writes `.e2e/ai-trace.json` in OTLP JSON. Each test attempt that
calls a model gets a trace with its agent steps, model calls, and tool calls.
The file can contain prompts and tool results. Treat it as sensitive.

See [AI trace output](https://e2e.com/docs/reference/cli#output) for the span
layout and how to send the file to an OTLP receiver.
