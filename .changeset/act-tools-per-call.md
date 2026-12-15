---
'e2e': patch
'@e2e-dev/core': patch
---

Add a `tools` option on `agent.act` to scope `defineTool` tools to a single step.

```ts
await agent.act('enter the verification code', {
  tools: { readInbox: defineTool(/* ... */) },
});
```

Custom executors declaring `tools: true` receive them on `step.tools`. See [Project tools](https://e2e.com/docs/tools#pass-a-tool-to-one-call).
