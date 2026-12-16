---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'e2e': patch
---

Add `app.openFiles` to open local documents on desktop app launch through LaunchServices on macOS, granting sandboxed apps such as Preview and TextEdit file access without permission dialogs.

```ts
export default {
  targets: [
    {
      name: 'preview',
      engine: desktop(),
      app: { bundleId: 'com.apple.Preview', openFiles: ['fixtures/sample.png'] },
    },
  ],
} satisfies E2EConfig;
```

See [openFiles](https://e2e.com/docs/reference/config#openfiles).
