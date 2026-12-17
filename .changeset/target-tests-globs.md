---
'e2e': patch
---

Add [`tests`, `grep`, and `grepInvert`](https://e2e.com/docs/reference/config#targets) to a target to replace project globs and filter test titles.

```ts
import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default defineConfig({
  targets: [{
    engine: web(),
    app: { url: 'http://localhost:3000' },
    tests: 'tests/**/*.e2e.ts',
    grep: /login/,
    grepInvert: /slow/,
  }],
});
```

Target filters omit excluded pairs from reports. CI ignores `.only` outside the selected targets' `tests` and `grep`. `--last-failed` drops failures when a target disappears or no longer runs the test. Targets with no runnable tests skip starting their `app.command`.
