---
"e2e": patch
"@e2e-dev/core": patch
---

Allow configured agent tools in `agents.<name>.tools` to access running project `services`.

```ts
agents: {
  default: {
    tools: {
      readCode: ({ services }) => defineTool(/* call services.inbox */),
    },
  },
}
```

`createAgent` now takes `CreateAgentOptions` instead of `AgentConfig`. See [Project tools](https://e2e.com/docs/tools#use-a-service-from-a-tool).
